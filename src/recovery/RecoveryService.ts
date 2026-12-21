import { promises as fs } from 'node:fs';
import path from 'node:path';
import { err, ngError, NightGuardException, ok, type Result, type RunId, type TaskId } from '../contracts/common.js';
import type { Checkpoint, RecoveryRecord, RunState } from '../contracts/persistence.js';
import type { Workspace } from '../contracts/repair.js';
import type { Task, TaskState } from '../contracts/tasks.js';
import { TERMINAL_TASK_STATES } from '../contracts/tasks.js';
import type { PullRequestRecord, PullRequestRef } from '../contracts/verification.js';
import type { CheckpointService } from '../core/checkpoints/CheckpointService.js';
import { atomicWrite } from '../persistence/atomicWrite.js';
import type { FileStateStore } from '../persistence/FileStateStore.js';
import { isPidAlive } from '../persistence/lock.js';

const COMPONENT = 'recovery/RecoveryService';

export interface RecoveryService {
  plan(runId: RunId): Promise<Result<RecoveryRecord>>;
  apply(record: RecoveryRecord): Promise<void>;
}

/** Ports to other owners' modules. Everything is injected so recovery stays testable without git/GitHub. */
export interface RecoveryDeps {
  store: FileStateStore;
  checkpoints: CheckpointService;
  workspace: {
    exists(ws: Workspace): Promise<boolean>;
    reset(ws: Workspace): Promise<void>;
    /** Does the persisted ChangeSet patch still match the worktree diff? */
    patchMatches(task: Task): Promise<boolean>;
  };
  /** Agneay: GitHubAdapter.findPullRequestByHead. Return null when none. */
  findPullRequestByHead(branch: string): Promise<PullRequestRecord | null>;
  /** Prasannaa: TaskStateMachine.transition — validates + persists + emits task.state_changed. */
  transition(runId: RunId, taskId: TaskId, to: TaskState, opts: { reason: string; patch?: Partial<Task> }): Promise<void>;
  /** Prasannaa: WorkflowEngine.resume. */
  resume(runId: RunId, record: RecoveryRecord): Promise<void>;
  prUrl?(number: number): string;
}

export const prMarker = (taskId: TaskId) => `<!-- nightguard:task=${taskId}`;

/** F65, F67, F68 — decides recovery from NightGuard state + git + GitHub. Omega records are evidence only. */
export class DefaultRecoveryService implements RecoveryService {
  constructor(private readonly d: RecoveryDeps) {}

  async plan(runId: RunId): Promise<Result<RecoveryRecord>> {
    const { store } = this.d;
    // 2. lock: a live engine still owns this run
    const pid = await this.readPid(runId);
    if (pid !== null && pid !== process.pid && isPidAlive(pid)) {
      return err(ngError('RUN_LOCKED', 'state', `run ${runId} is still owned by live pid ${pid}`, { component: COMPONENT, operation: 'plan', runId, details: { pid } }));
    }
    // 1. state vs checkpoint
    const reconciled = await this.loadReconciled(runId);
    if (!reconciled.ok) return reconciled;
    const { state, checkpoint } = reconciled.value;
    const fromSeq = checkpoint?.seq ?? 0;

    await store.appendEvent({ runId, type: 'recovery.started', status: 'started', data: { fromSeq } });

    const record: RecoveryRecord = {
      runId, recoveredAt: new Date().toISOString(), fromCheckpointSeq: fromSeq,
      completed: [], toResume: [], needsHuman: [], outcome: 'recovered',
    };
    const interrupted: { taskId: TaskId; lastState: TaskState; lastStage: string }[] = [];

    try {
      for (const task of Object.values(state.tasks)) {
        await this.classify(runId, state, task, record, interrupted);
      }
    } catch (e: any) {
      const error = e instanceof NightGuardException ? e.error
        : ngError('RECOVERY_UNSAFE', 'state', `recovery could not reconcile run ${runId}: ${e?.message}`, { component: COMPONENT, operation: 'plan', runId });
      record.outcome = 'failed';
      await store.appendEvent({ runId, type: 'recovery.failed', status: 'failed', error, data: { fromSeq } });
      return err(error);
    }

    await store.appendEvent({ runId, type: 'recovery.interrupted_detected', status: 'info', data: { fromSeq, taskIds: interrupted.map((t) => t.taskId), tasks: interrupted } });
    if (record.needsHuman.length) record.outcome = 'partially_recovered';

    // 4. persist record, checkpoint, emit
    await store.update(runId, (s) => {
      s.recoveries = [...(s.recoveries ?? []), record];
      if (checkpoint) s.session.resumedFrom = [...(s.session.resumedFrom ?? []), { checkpointId: checkpoint.checkpointId, at: record.recoveredAt }];
    });
    await this.d.checkpoints.write(runId, 'recovery_completed');
    await store.appendEvent({
      runId, type: 'recovery.completed', status: 'succeeded',
      data: { fromSeq, outcome: record.outcome, completed: record.completed, toResume: record.toResume, needsHuman: record.needsHuman, taskIds: record.toResume.map((t) => t.taskId) },
    });
    return ok(record);
  }

  async apply(record: RecoveryRecord): Promise<void> {
    await atomicWrite(path.join(this.d.store.runDir(record.runId), 'pid'), String(process.pid));
    await this.d.resume(record.runId, record);
  }

  private async classify(runId: RunId, state: RunState, task: Task, rec: RecoveryRecord, interrupted: { taskId: TaskId; lastState: TaskState; lastStage: string }[]) {
    const { store } = this.d;
    const t = (to: TaskState, reason: string, patch?: Partial<Task>) => this.d.transition(runId, task.taskId, to, { reason, patch });
    const markInterrupted = async () => {
      interrupted.push({ taskId: task.taskId, lastState: task.state, lastStage: task.stage });
      if (task.state !== 'interrupted') await t('interrupted', `recovery: was ${task.state} (${task.stage})`);
    };
    const restartStage = async (bumpAttempt: boolean) => {
      if (task.workspace && (await this.d.workspace.exists(task.workspace))) {
        await this.d.workspace.reset(task.workspace);
        await store.appendEvent({ runId, type: 'workspace.reset', taskId: task.taskId, status: 'info', data: { path: task.workspace.path, branch: task.workspace.branch, baseSha: task.workspace.baseSha } });
      }
      const attempt = bumpAttempt ? task.attempt + 1 : task.attempt;
      if (attempt > task.maxAttempts) {
        await t('failed', 'retries_exhausted');
        rec.completed.push(task.taskId);
        return;
      }
      await t('retry_pending', 'recovery: restart_stage', { attempt });
      rec.toResume.push({ taskId: task.taskId, action: 'restart_stage' });
    };
    const human = async (reason: string) => {
      await t('awaiting_human_review', reason);
      rec.needsHuman.push({ taskId: task.taskId, reason });
    };

    // completed: keep
    if (TERMINAL_TASK_STATES.includes(task.state) && !(task.state === 'accepted' && !task.pullRequest)) {
      rec.completed.push(task.taskId);
      await store.appendEvent({ runId, type: 'task.skipped_on_resume', taskId: task.taskId, status: 'info', data: { state: task.state, fromSeq: rec.fromCheckpointSeq } });
      return;
    }
    // still waiting to run: the engine dispatches them normally
    if (task.state === 'queued' || task.state === 'retry_pending' || task.state === 'rejected') return;

    const effective: TaskState = task.state === 'interrupted'
      ? (task.stage === 'verify' || task.stage === 'publish' ? 'verifying' : task.stage === 'repair' ? 'running' : 'assigned')
      : task.state;

    if (effective === 'assigned') {
      await markInterrupted();
      await restartStage(false); // nothing ran
      return;
    }
    if (effective === 'running') {
      await markInterrupted();
      await restartStage(true);
      return;
    }
    // verifying, or accepted without a persisted PR ref
    const branch = task.workspace?.branch;
    const pr = branch ? await this.d.findPullRequestByHead(branch) : null;
    const prMatches = !!pr && (pr.body === undefined || pr.body.includes(prMarker(task.taskId)));
    const verification = task.lastExecutionId ? state.verifications?.[task.lastExecutionId] : undefined;
    const accepted = verification?.decision === 'accepted';

    if (task.state === 'accepted') {
      // accepted but PR ref not persisted: PrService will dedupe via ledger/GitHub
      if (pr && prMatches) {
        await store.update(runId, (s) => { s.tasks[task.taskId]!.pullRequest = this.toRef(pr); });
        await store.appendEvent({ runId, type: 'pr.reused', taskId: task.taskId, status: 'info', data: { number: pr.number, url: this.toRef(pr).url } });
        rec.completed.push(task.taskId);
      } else {
        rec.toResume.push({ taskId: task.taskId, action: 'reconcile_pr' });
      }
      return;
    }

    await markInterrupted();
    if (pr && prMatches) {
      if (accepted) {
        await t('accepted', 'recovery: reconcile_pr', { pullRequest: this.toRef(pr) });
        await store.appendEvent({ runId, type: 'pr.reused', taskId: task.taskId, status: 'info', data: { number: pr.number, url: this.toRef(pr).url } });
        rec.toResume.push({ taskId: task.taskId, action: 'reconcile_pr' });
      } else {
        await human('needs_human: PR exists but no accepted verification result is persisted');
      }
      return;
    }
    if (pr && !prMatches) { await human(`needs_human: branch ${branch} has PR #${pr.number} without NightGuard marker`); return; }
    if (accepted) {
      // verified & accepted but crashed before the state change was persisted: re-verify rather than trust
      await t('verifying', 'recovery: rerun_verification');
      rec.toResume.push({ taskId: task.taskId, action: 'rerun_verification' });
      return;
    }
    if (await this.d.workspace.patchMatches(task)) {
      await t('verifying', 'recovery: rerun_verification');
      rec.toResume.push({ taskId: task.taskId, action: 'rerun_verification' });
    } else {
      await restartStage(true);
    }
  }

  private toRef(pr: PullRequestRecord): PullRequestRef {
    return { number: pr.number, url: this.d.prUrl?.(pr.number) ?? `#${pr.number}`, head: pr.head, base: pr.base, draft: pr.draft, createdAt: pr.updatedAt, reused: true };
  }

  private async readPid(runId: RunId): Promise<number | null> {
    try { return Number((await fs.readFile(path.join(this.d.store.runDir(runId), 'pid'), 'utf8')).trim()); } catch { return null; }
  }

  /**
   * Loads state.json and validates it against the latest checkpoint + events after it.
   * Falls back to the checkpoint snapshot (+ replayed task.state_changed events) on corruption or mismatch.
   */
  private async loadReconciled(runId: RunId): Promise<Result<{ state: RunState; checkpoint: Checkpoint | null }>> {
    const { store } = this.d;
    store.forget(runId);
    const loaded = await store.load(runId);
    const checkpoint = await store.latestCheckpoint(runId);
    if (loaded.ok) {
      if (!checkpoint) return ok({ state: loaded.value, checkpoint });
      const replayed = await this.replay(runId, checkpoint, null);
      const mismatch = replayed && Object.entries(replayed).filter(([id, st]) => loaded.value.tasks[id] && loaded.value.tasks[id]!.state !== st);
      // state.json is persisted before task.state_changed is emitted (§9), so it may lead the log by one
      // transition. A valid state.json is authoritative; differences are recorded as evidence only.
      if (mismatch && mismatch.length) {
        await store.appendEvent({ runId, type: 'recovery.state_reconciled', status: 'info', data: { fromSeq: checkpoint.seq, reason: 'state_ahead_of_events', tasks: Object.fromEntries(mismatch) } });
      }
      return ok({ state: loaded.value, checkpoint });
    } else if (loaded.error.code === 'STATE_INCOMPATIBLE' || loaded.error.code === 'RUN_NOT_FOUND' || !checkpoint) {
      return loaded.error.code === 'STATE_CORRUPT'
        ? err(ngError('RECOVERY_UNSAFE', 'state', `state.json is corrupt and no valid checkpoint exists: ${loaded.error.message}`, { component: COMPONENT, operation: 'plan', runId }))
        : err(loaded.error);
    }
    if (!checkpoint) return err(ngError('RECOVERY_UNSAFE', 'state', 'no valid checkpoint', { component: COMPONENT, operation: 'plan', runId }));
    const cp = await store.readCheckpoint(runId, checkpoint.seq);
    const snap = cp ? await store.readStateFile(path.join(store.checkpointsDir(runId), `${checkpoint.seq}.state.json`), runId) : null;
    if (!snap || !snap.ok) return err(ngError('RECOVERY_UNSAFE', 'state', `checkpoint ${checkpoint.checkpointId} snapshot unreadable`, { component: COMPONENT, operation: 'plan', runId }));
    const state = snap.value;
    const replayed = await this.replay(runId, checkpoint, state);
    for (const [id, st] of Object.entries(replayed ?? {})) if (state.tasks[id]) state.tasks[id]!.state = st;
    await atomicWrite(path.join(store.runDir(runId), 'state.json'), JSON.stringify(state, null, 2));
    store.forget(runId);
    await store.load(runId);
    await store.appendEvent({ runId, type: 'recovery.state_reconciled', status: 'info', data: { fromSeq: checkpoint.seq, reason: loaded.ok ? 'state_event_mismatch' : loaded.error.code } });
    return ok({ state, checkpoint });
  }

  /** Final task states implied by task.state_changed events after the checkpoint. */
  private async replay(runId: RunId, cp: Checkpoint, _base: RunState | null): Promise<Record<TaskId, TaskState> | null> {
    const out: Record<TaskId, TaskState> = {};
    let any = false;
    for await (const ev of this.d.store.readEvents(runId, { afterSeq: cp.lastEventSeq })) {
      if (ev.type === 'task.state_changed' && ev.taskId && typeof ev.data.to === 'string') { out[ev.taskId] = ev.data.to as TaskState; any = true; }
    }
    return any ? out : null;
  }
}
