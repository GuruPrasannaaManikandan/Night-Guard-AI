/**
 * RecoveryService — doc 03 §5, F65/F67/F68. Decides from NightGuard state + git + GitHub; Omega records are
 * evidence only.
 *
 * Split agreed with orchestration (OMEGA_INTEGRATION_NOTES §4):
 *   plan(runId)    read-only: lock check, state ↔ checkpoint reconciliation, task classification, events
 *                  `recovery.started`, `recovery.interrupted_detected`, `task.skipped_on_resume`; the
 *                  RecoveryRecord is stored as artifact `recovery/<recoveredAt>.json`.
 *   apply(record)  called by WorkflowEngine.resume: every change goes through TaskStateMachine (recovery: true),
 *                  worktrees are reset, resumable tasks end `queued` (the engine only launches queued tasks),
 *                  then checkpoint `recovery_completed` and `recovery.completed`.
 */
import path from 'node:path';
import type { NightGuardError, Result, RunId, TaskId } from '../contracts/common.js';
import type { EventBus, EventInput } from '../contracts/events.js';
import type { RecoveryRecord, RunState } from '../contracts/persistence.js';
import type { StateReason, Task, TaskState } from '../contracts/tasks.js';
import { TERMINAL_TASK_STATES } from '../contracts/tasks.js';
import type { PullRequestRecord, PullRequestRef, VerificationResult } from '../contracts/verification.js';
import type { Workspace } from '../contracts/workspace.js';
import { fail, makeError, NightGuardFailure, ok, toNightGuardError } from '../core/errors.js';
import { atomicWrite } from '../persistence/atomicWrite.js';
import type { FileStateStore } from '../persistence/FileStateStore.js';
import { isPidAlive } from '../persistence/lock.js';
import { verificationArtifactPath } from '../verification/artifacts.js';
import { hasMarker, prUrl } from '../verification/PrService.js';
import type { GitHubPort } from '../verification/PrService.js';
import { promises as fs } from 'node:fs';

const C = 'recovery/RecoveryService';

export interface RecoveryService {
  plan(runId: RunId): Promise<Result<RecoveryRecord>>;
  apply(record: RecoveryRecord): Promise<void>;
}

/** Subset of TaskStateMachine.transition's context that recovery uses (core/tasks/TaskStateMachine.ts). */
export interface RecoveryTransitionContext {
  reason?: StateReason;
  error?: NightGuardError;
  verification?: VerificationResult;
  recovery?: boolean;
  keepAttempt?: boolean;
}
export type TransitionFn = (
  runId: RunId,
  taskId: TaskId,
  to: TaskState,
  ctx?: RecoveryTransitionContext,
) => Promise<Task>;

export interface RecoveryDeps {
  store: FileStateStore;
  bus: Pick<EventBus, 'emit'>;
  /** Prasannaa: `sm.transition.bind(sm)`. */
  transition: TransitionFn;
  workspace: {
    exists(ws: Workspace): Promise<boolean>;
    reset(ws: Workspace): Promise<void>;
    /** Does the worktree still hold exactly the change that was being verified? */
    patchMatches(task: Task): Promise<boolean>;
  };
  /** Agneay: GitHubAdapter.findPullRequestByHead (pass the adapter's method). */
  findPullRequestByHead: GitHubPort['findPullRequestByHead'];
  /** GitHubRepository.htmlUrl, for canonical PR URLs. */
  repoHtmlUrl: string;
  /** `.nightguard/locks` (SessionManager D16): a live pid in `<repositoryId>.lock` ⇒ RUN_LOCKED. */
  locksDir?: string;
  /**
   * Optional engine hooks. Without them recovery falls back to safe behaviour that the current engine can run:
   * rerun_verification → restart the stage (re-repair + verify); reconcile_pr without a PR → leave accepted,
   * record PR_CREATE_FAILED on the task so the report shows it.
   */
  rerunVerification?: (runId: RunId, taskId: TaskId) => Promise<void>;
  publishAccepted?: (runId: RunId, taskId: TaskId) => Promise<void>;
}

const ACTIVE: readonly TaskState[] = ['assigned', 'running', 'verifying'];

export class DefaultRecoveryService implements RecoveryService {
  constructor(private readonly d: RecoveryDeps) {}

  private emit(e: EventInput): Promise<unknown> {
    return this.d.bus.emit(e);
  }

  // ------------------------------------------------------------------ plan
  async plan(runId: RunId): Promise<Result<RecoveryRecord>> {
    try {
      return await this.planRun(runId);
    } catch (e) {
      // e.g. a corrupt events.jsonl: recovery refuses instead of guessing
      return fail(toNightGuardError(e, 'RECOVERY_UNSAFE', C, 'plan', { runId }));
    }
  }

  private async planRun(runId: RunId): Promise<Result<RecoveryRecord>> {
    const pid = await this.ownerPid(runId);
    if (pid !== null && pid !== process.pid && isPidAlive(pid)) {
      return fail(
        makeError('RUN_LOCKED', `run ${runId} is still owned by live pid ${pid}`, C, 'plan', {
          runId,
          details: { pid },
        }),
      );
    }
    const reconciled = await this.loadReconciled(runId);
    if (!reconciled.ok) {
      await this.emit({
        runId,
        type: 'recovery.failed',
        status: 'failed',
        error: reconciled.error,
        data: {},
      }).catch(() => undefined);
      return reconciled;
    }
    const { state, fromSeq } = reconciled.value;
    await this.emit({ runId, type: 'recovery.started', status: 'started', data: { fromSeq } });

    const record: RecoveryRecord = {
      runId,
      recoveredAt: new Date().toISOString(),
      fromCheckpointSeq: fromSeq,
      completed: [],
      toResume: [],
      needsHuman: [],
      outcome: 'recovered',
    };
    const interrupted: { taskId: TaskId; lastState: TaskState; lastStage: string }[] = [];
    try {
      for (const task of Object.values(state.tasks)) await this.classify(runId, task, record, interrupted);
    } catch (e) {
      const error = toNightGuardError(e, 'RECOVERY_UNSAFE', C, 'plan', { runId });
      await this.emit({ runId, type: 'recovery.failed', status: 'failed', error, data: { fromSeq } });
      return fail(error);
    }
    if (record.needsHuman.length) record.outcome = 'partially_recovered';
    await this.emit({
      runId,
      type: 'recovery.interrupted_detected',
      status: 'info',
      data: { fromSeq, taskIds: interrupted.map((t) => t.taskId), tasks: interrupted },
    });
    await this.d.store.writeArtifact(runId, recordPath(record), record);
    return ok(record);
  }

  private async classify(
    runId: RunId,
    task: Task,
    rec: RecoveryRecord,
    interrupted: { taskId: TaskId; lastState: TaskState; lastStage: string }[],
  ): Promise<void> {
    const resume = (action: RecoveryRecord['toResume'][number]['action']) =>
      rec.toResume.push({ taskId: task.taskId, action });
    const human = (reason: string) => rec.needsHuman.push({ taskId: task.taskId, reason });

    if (TERMINAL_TASK_STATES.includes(task.state) && !(task.state === 'accepted' && !task.pullRequest)) {
      rec.completed.push(task.taskId);
      await this.emit({
        runId,
        type: 'task.skipped_on_resume',
        taskId: task.taskId,
        status: 'info',
        data: { state: task.state, fromSeq: rec.fromCheckpointSeq },
      });
      return;
    }
    if (task.state === 'queued') return; // the engine dispatches it normally
    if (task.state === 'retry_pending' || task.state === 'rejected') {
      resume('restart_stage'); // its requeue timer died with the process
      return;
    }

    const effective: TaskState =
      task.state === 'interrupted'
        ? task.stage === 'verify' || task.stage === 'publish'
          ? 'verifying'
          : task.stage === 'repair'
            ? 'running'
            : 'assigned'
        : task.state;
    if (ACTIVE.includes(task.state) || task.state === 'interrupted') {
      interrupted.push({ taskId: task.taskId, lastState: task.state, lastStage: task.stage });
    }
    if (effective === 'assigned' || effective === 'running') {
      resume('restart_stage');
      return;
    }

    // verifying (or interrupted in verify/publish), or accepted without a persisted PR ref
    const branch = task.workspace?.branch;
    const pr = branch ? await this.findPr(branch) : null;
    const marked = !!pr && hasMarker(pr.body, task.taskId);
    const accepted = (await this.acceptedResult(runId, task)) !== null;

    if (task.state === 'accepted') {
      resume('reconcile_pr'); // PR found ⇒ link it; none ⇒ publish (PrService dedupes)
      return;
    }
    if (pr && !marked)
      return void human(`branch ${branch} has PR #${pr.number} without the NightGuard marker`);
    if (pr && marked && accepted) return void resume('reconcile_pr');
    if (pr && marked) return void human('PR exists but no accepted VerificationResult is persisted');
    if (await this.d.workspace.patchMatches(task)) return void resume('rerun_verification');
    resume('restart_stage');
  }

  // ------------------------------------------------------------------ apply
  async apply(record: RecoveryRecord): Promise<void> {
    const { runId } = record;
    const { store } = this.d;
    try {
      for (const item of record.toResume) {
        const task = await this.task(runId, item.taskId);
        if (!task) continue;
        if (item.action === 'restart_stage') await this.restartStage(runId, task);
        else if (item.action === 'rerun_verification') await this.rerunVerification(runId, task);
        else await this.reconcilePr(runId, task);
      }
      for (const h of record.needsHuman) {
        const task = await this.task(runId, h.taskId);
        if (!task || TERMINAL_TASK_STATES.includes(task.state)) continue;
        await this.toInterrupted(runId, task);
        await this.d.transition(runId, task.taskId, 'awaiting_human_review', {
          reason: `needs_human: ${h.reason}`,
          recovery: true,
        });
      }
      const cp = await store.writeCheckpoint(runId, 'recovery_completed');
      await store.update(runId, (s) => {
        s.session.resumedFrom = [
          ...(s.session.resumedFrom ?? []),
          {
            checkpointId: cp.ok ? cp.value.checkpointId : `${runId}#${record.fromCheckpointSeq}`,
            at: record.recoveredAt,
          },
        ];
      });
      await this.emit({
        runId,
        type: 'recovery.completed',
        status: 'succeeded',
        data: {
          fromSeq: record.fromCheckpointSeq,
          outcome: record.outcome,
          completed: record.completed,
          toResume: record.toResume,
          needsHuman: record.needsHuman,
          taskIds: record.toResume.map((t) => t.taskId),
        },
      });
      await atomicWrite(
        path.join(store.runDir(runId), 'recovery', 'last-applied.json'),
        JSON.stringify(record),
      );
    } catch (e) {
      const error = toNightGuardError(e, 'RECOVERY_UNSAFE', C, 'apply', { runId });
      await this.emit({ runId, type: 'recovery.failed', status: 'failed', error, data: {} }).catch(
        () => undefined,
      );
      throw new NightGuardFailure(error);
    }
  }

  private async toInterrupted(runId: RunId, task: Task): Promise<Task> {
    if (!ACTIVE.includes(task.state)) return task;
    return this.d.transition(runId, task.taskId, 'interrupted', { reason: 'interrupted', recovery: true });
  }

  /** Back to `queued` with the same taskId. Attempt +1, except when the interrupted work never started. */
  private async restartStage(runId: RunId, task: Task): Promise<void> {
    const neverStarted = task.state === 'assigned' || (task.state === 'interrupted' && task.stage === 'plan');
    let t = await this.toInterrupted(runId, task);
    if (t.workspace && (await this.d.workspace.exists(t.workspace))) {
      await this.d.workspace.reset(t.workspace); // Tirion is not idempotent: always restart from baseSha
      await this.emit({
        runId,
        type: 'workspace.reset',
        taskId: t.taskId,
        status: 'info',
        data: { path: t.workspace.path, branch: t.workspace.branch, baseSha: t.workspace.baseSha },
      });
    }
    if (t.state === 'interrupted') {
      t = await this.d.transition(runId, t.taskId, 'retry_pending', {
        reason: 'recovery_restart',
        recovery: true,
      });
    } else if (t.state === 'rejected') {
      if (t.attempt >= t.maxAttempts) {
        await this.d.transition(runId, t.taskId, 'failed', { reason: 'retries_exhausted' });
        return;
      }
      t = await this.d.transition(runId, t.taskId, 'retry_pending', { reason: t.stateReason ?? 'rejected' });
    }
    if (t.state !== 'retry_pending') return;
    if (!neverStarted && t.attempt + 1 > t.maxAttempts) {
      await this.d.transition(runId, t.taskId, 'failed', { reason: 'retries_exhausted' });
      return;
    }
    await this.d.transition(runId, t.taskId, 'queued', { keepAttempt: neverStarted });
  }

  private async rerunVerification(runId: RunId, task: Task): Promise<void> {
    if (!this.d.rerunVerification) {
      await this.emit({
        runId,
        type: 'recovery.state_reconciled',
        taskId: task.taskId,
        status: 'info',
        data: {
          action: 'rerun_verification',
          fallback: 'restart_stage',
          why: 'engine has no rerunVerification hook',
        },
      });
      return this.restartStage(runId, task);
    }
    await this.toInterrupted(runId, task);
    await this.d.transition(runId, task.taskId, 'verifying', { recovery: true });
    await this.d.rerunVerification(runId, task.taskId);
  }

  private async reconcilePr(runId: RunId, task: Task): Promise<void> {
    const found = task.workspace ? await this.findPr(task.workspace.branch) : null;
    const pr = found && hasMarker(found.body, task.taskId) ? found : null;
    if (task.state !== 'accepted') {
      const result = await this.acceptedResult(runId, task);
      if (!result) {
        await this.toInterrupted(runId, task);
        await this.d.transition(runId, task.taskId, 'awaiting_human_review', {
          reason: 'needs_human: accepted VerificationResult missing at apply time',
          recovery: true,
        });
        return;
      }
      await this.toInterrupted(runId, task);
      await this.d.transition(runId, task.taskId, 'accepted', { verification: result, recovery: true });
    }
    if (pr) {
      const ref = toRef(pr, this.d.repoHtmlUrl);
      await this.d.store.update(runId, (s) => {
        const t = s.tasks[task.taskId];
        if (t) t.pullRequest = ref;
      });
      await this.emit({
        runId,
        type: 'pr.reused',
        taskId: task.taskId,
        status: 'info',
        data: { number: ref.number, url: ref.url },
      });
      return;
    }
    if (this.d.publishAccepted) return this.d.publishAccepted(runId, task.taskId);
    const error = makeError(
      'PR_CREATE_FAILED',
      'accepted before crash; PR not created yet (no publish hook)',
      C,
      'apply',
      {
        runId,
        taskId: task.taskId,
      },
    );
    await this.d.store.update(runId, (s) => {
      const t = s.tasks[task.taskId];
      if (t) t.lastError = error;
    });
  }

  // ------------------------------------------------------------------ helpers
  private async task(runId: RunId, taskId: TaskId): Promise<Task | undefined> {
    const s = await this.d.store.load(runId);
    return s.ok ? s.value.tasks[taskId] : undefined;
  }

  private async acceptedResult(runId: RunId, task: Task): Promise<VerificationResult | null> {
    if (!task.lastExecutionId) return null;
    const r = await this.d.store.readArtifact<VerificationResult>(
      runId,
      verificationArtifactPath(task.lastExecutionId),
    );
    return r?.decision === 'accepted' && r.taskId === task.taskId ? r : null;
  }

  /** A failed lookup is not "no PR": recovery must not guess, so it fails (RECOVERY_UNSAFE via plan/apply). */
  private async findPr(branch: string): Promise<(PullRequestRecord & { body?: string }) | null> {
    const r = await this.d.findPullRequestByHead(branch);
    if (!r.ok) throw new NightGuardFailure(r.error);
    return r.value;
  }

  /** Owner pid from runs/<runId>/pid.json, else from the repository lock if it belongs to this run. */
  private async ownerPid(runId: RunId): Promise<number | null> {
    const j = await this.d.store.readArtifact<{ pid?: number }>(runId, 'pid.json');
    if (typeof j?.pid === 'number' && isPidAlive(j.pid)) return j.pid;
    if (this.d.locksDir) {
      const s = await this.d.store.load(runId);
      if (s.ok) {
        const lock = await fs
          .readFile(path.join(this.d.locksDir, `${s.value.session.repositoryId}.lock`), 'utf8')
          .then((t) => JSON.parse(t) as { pid?: number; runId?: string })
          .catch(() => null);
        if (lock && typeof lock.pid === 'number' && (lock.runId === undefined || lock.runId === runId))
          return lock.pid;
      }
    }
    return typeof j?.pid === 'number' ? j.pid : null;
  }

  /**
   * doc 03 §5 step 1. state.json is persisted before `task.state_changed` is emitted (§9 D7), so a valid
   * state.json may lead the log by one transition: it is authoritative, differences are logged. Only a corrupt
   * state.json falls back to the checkpoint snapshot + replayed task.state_changed events.
   */
  private async loadReconciled(runId: RunId): Promise<Result<{ state: RunState; fromSeq: number }>> {
    const { store } = this.d;
    store.forget(runId);
    const loaded = await store.load(runId);
    const stored = await store.latestStoredCheckpoint(runId);
    const fromSeq = stored?.checkpoint.seq ?? 0;
    if (loaded.ok) {
      if (stored) {
        const replayed = await this.replay(runId, stored.checkpoint.lastEventSeq);
        const behind = Object.entries(replayed).filter(
          ([id, st]) => loaded.value.tasks[id] && loaded.value.tasks[id]!.state !== st,
        );
        if (behind.length) {
          await this.emit({
            runId,
            type: 'recovery.state_reconciled',
            status: 'info',
            data: { fromSeq, reason: 'state_ahead_of_events', tasks: Object.fromEntries(behind) },
          });
        }
      }
      return ok({ state: loaded.value, fromSeq });
    }
    if (loaded.error.code !== 'STATE_CORRUPT') return fail(loaded.error);
    if (!stored) {
      return fail(
        makeError(
          'RECOVERY_UNSAFE',
          `state.json is corrupt and no valid checkpoint exists: ${loaded.error.message}`,
          C,
          'plan',
          {
            runId,
          },
        ),
      );
    }
    const snap = await store.readStateFile(
      path.join(store.checkpointsDir(runId), `${fromSeq}.state.json`),
      runId,
    );
    if (!snap.ok) {
      return fail(
        makeError('RECOVERY_UNSAFE', `checkpoint ${runId}#${fromSeq} snapshot unreadable`, C, 'plan', {
          runId,
        }),
      );
    }
    const state = snap.value;
    for (const [id, st] of Object.entries(await this.replay(runId, stored.checkpoint.lastEventSeq))) {
      if (state.tasks[id]) state.tasks[id]!.state = st;
    }
    await atomicWrite(path.join(store.runDir(runId), 'state.json'), JSON.stringify(state, null, 2));
    store.forget(runId);
    const reloaded = await store.load(runId);
    if (!reloaded.ok) return fail(reloaded.error);
    await this.emit({
      runId,
      type: 'recovery.state_reconciled',
      status: 'info',
      data: { fromSeq, reason: 'STATE_CORRUPT' },
    });
    return ok({ state: reloaded.value, fromSeq });
  }

  /** Final task states implied by task.state_changed events after `afterSeq`. */
  private async replay(runId: RunId, afterSeq: number): Promise<Record<TaskId, TaskState>> {
    const out: Record<TaskId, TaskState> = {};
    for await (const ev of this.d.store.readEvents(runId, { afterSeq })) {
      if (ev.type === 'task.state_changed' && ev.taskId && typeof ev.data.to === 'string') {
        out[ev.taskId] = ev.data.to as TaskState;
      }
    }
    return out;
  }
}

const recordPath = (r: RecoveryRecord): string => `recovery/${r.recoveredAt.replace(/[:.]/g, '-')}.json`;

function toRef(pr: PullRequestRecord, repoHtmlUrl: string): PullRequestRef {
  return {
    number: pr.number,
    url: prUrl(repoHtmlUrl, pr.number),
    head: pr.head,
    base: pr.base,
    draft: pr.draft,
    createdAt: pr.updatedAt,
    reused: true,
  };
}
