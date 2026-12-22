/**
 * WorkflowEngine — F43 Execution Coordination, F72 Autonomous Execution, F78 limits (doc 01 §4.6).
 *
 *   discover()  scout + planner (Omega), at start and every rediscoverEveryMinutes (D1 discovery cycles)
 *   loop        ready = TaskGraph.ready(states) by score; launch while active < maxConcurrentTasks;
 *               wait for a finish / wake-up / tick; stop on stop request, deadline, task budget or idle
 *   per task    dispatch → repair (Omega subagent) → verify (verifier agent) → accepted → publish
 *   finish()    reporter, final session state, checkpoint, flush, session.completed | session.stopped
 *
 * The engine never writes Task.state directly (TaskStateMachine only), never implements retry policy
 * (RetryPolicy port) or persistence (StateStore port).
 */
import type { AgentId, NightGuardError, Result, RunId, TaskId } from '../contracts/common.js';
import type { EventBus } from '../contracts/events.js';
import type { ExecutionLimits, MaintenanceSession, SessionState } from '../contracts/orchestration.js';
import type { RecoveryRecord, RunState, StateStore } from '../contracts/persistence.js';
import type { RepairPlan } from '../contracts/maintenance.js';
import type { Task, TaskState } from '../contracts/tasks.js';
import { TASK_STATES } from '../contracts/tasks.js';
import type { PullRequestRef, VerificationResult } from '../contracts/verification.js';
import type { Workspace } from '../contracts/workspace.js';
import { discoveryTaskIdOf, executionIdOf } from '../contracts/ids.js';
import type { DiscoverInputs } from '../agents/tools.js';
import { NightGuardFailure, fail, makeError, toNightGuardError } from '../core/errors.js';
import { TaskGraph } from '../core/tasks/TaskGraph.js';
import { isTerminal } from '../core/tasks/TaskStateMachine.js';
import type { TaskStateMachine } from '../core/tasks/TaskStateMachine.js';
import type { StageContext } from '../core/workflows/stages.js';
import type {
  DiscoverStage,
  PublishStage,
  RepairStage,
  ReportStage,
  VerifyStage,
} from '../core/workflows/techDebtWorkflow.js';
import type { AgentFailureHandler } from './AgentFailureHandler.js';
import type { AgentStatusTracker } from './AgentStatusTracker.js';
import type { HandoffManager, HandoffRecord } from './HandoffManager.js';
import type { RecoveryService, TaskRegistry, VerificationResultReader } from './ports.js';
import type { TaskAssignment, TaskDispatcher } from './TaskDispatcher.js';

const C = 'orchestration/WorkflowEngine';
const TICK_MS = 5_000;
const SHUTDOWN_GRACE_MS = 30_000;
const DISCOVERY_RETRY_MS = 30_000;
const ACTIVE_STATES: readonly TaskState[] = ['assigned', 'running', 'verifying'];
const INTERRUPT_TRIES = 3;

export interface EngineStages {
  discover: Pick<DiscoverStage, 'run'>;
  repair: Pick<RepairStage, 'run'>;
  verify: Pick<VerifyStage, 'run'>;
  publish: Pick<PublishStage, 'run'>;
  report: Pick<ReportStage, 'run'>;
}

export interface WorkflowEngineDeps {
  runId: RunId;
  limits: ExecutionLimits;
  store: StateStore;
  bus: EventBus;
  sm: TaskStateMachine;
  tracker: AgentStatusTracker;
  dispatcher: TaskDispatcher;
  handoffs: HandoffManager;
  failures: AgentFailureHandler;
  registry: TaskRegistry;
  recovery?: RecoveryService;
  /** Reads a persisted VerificationResult, to publish a task accepted before a crash (proposal C21). */
  verificationResults?: VerificationResultReader;
  stages: EngineStages;
  discoverInputs: Omit<DiscoverInputs, 'discoveryTaskId' | 'maxAttempts' | 'baseSha' | 'repositoryId'>;
  /** false: an accepted task without a pull request is not `unpublished`. */
  createPullRequests?: boolean;
  now?: () => number;
  tickMs?: number;
  shutdownGraceMs?: number;
  /** Wait before a failed first discovery is tried again; default 30 s. */
  discoveryRetryMs?: number;
}

export type EngineOutcome = {
  state: Extract<SessionState, 'completed' | 'stopped' | 'failed'>;
  reason: string;
  /** Accepted tasks that have no pull request (C23). Absent when every accepted repair was published. */
  unpublished?: TaskId[];
};

export class WorkflowEngine {
  private readonly graph = new TaskGraph();
  private readonly active = new Map<TaskId, Promise<void>>();
  private readonly retryTimers = new Map<TaskId, NodeJS.Timeout>();
  private readonly lastHandoff = new Map<string, HandoffRecord>();
  private readonly assignments = new Map<TaskId, TaskAssignment[]>();
  /** Tasks left queued because their agent was unavailable (F40), with that agent. */
  private readonly waitingForAgent = new Map<TaskId, AgentId>();
  private crashErr: NightGuardError | null = null;
  private readonly controller = new AbortController();
  private session!: MaintenanceSession;
  private stopReason: string | null = null;
  private paused: NightGuardError | null = null;
  private wake: () => void = () => undefined;
  private readonly startedIds = new Set<TaskId>();
  private budgetReported = false;
  private cycle = 0;
  private lastDiscoveryRetryable = false;
  private maxConcurrentObserved = 0;
  private done: Promise<EngineOutcome> | null = null;

  constructor(private readonly d: WorkflowEngineDeps) {}

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  /** Highest number of tasks that ran at once (F43 assertion support). */
  get peakConcurrency(): number {
    return this.maxConcurrentObserved;
  }
  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /** True while the task waits for an agent that is still unavailable; clears once it is available. */
  private stillWaitingForAgent(taskId: TaskId): boolean {
    const agentId = this.waitingForAgent.get(taskId);
    if (!agentId) return false;
    if (this.d.tracker.isAvailable(agentId)) {
      this.waitingForAgent.delete(taskId);
      return false;
    }
    return true;
  }

  /** F40: every assignment made for a task in this run (repair, verify), with omegaRunId once known. */
  assignmentsOf(taskId: TaskId): readonly TaskAssignment[] {
    return this.assignments.get(taskId) ?? [];
  }

  private recordAssignment(a: TaskAssignment): void {
    const list = (this.assignments.get(a.taskId) ?? []).filter((x) => x.executionId !== a.executionId);
    this.assignments.set(a.taskId, [...list, a]);
  }

  /** D7: a failed checkpoint pauses dispatch until a checkpoint succeeds again. */
  onCheckpointFailure(error: NightGuardError): void {
    this.paused = error;
  }

  start(session: MaintenanceSession): Promise<EngineOutcome> {
    if (this.done) return this.done;
    this.session = session;
    this.done = this.run(false).catch((err) => this.crashed(err));
    return this.done;
  }

  resume(session: MaintenanceSession, record: RecoveryRecord): Promise<EngineOutcome> {
    if (this.done) return this.done;
    this.session = session;
    this.done = (async () => {
      try {
        if (!this.d.recovery)
          throw new NightGuardFailure(makeError('RECOVERY_UNSAFE', 'no RecoveryService', C, 'resume'));
        await this.d.recovery.apply(record); // Deeraj: reconciles interrupted tasks through the state machine
        await this.continueRecoveredTasks(record);
      } catch (err) {
        // A failed recovery ends the session like any other crash: never `recovering` / `running` afterwards.
        const error = toNightGuardError(err, 'RECOVERY_UNSAFE', C, 'resume', { runId: this.d.runId });
        return this.crashed(new NightGuardFailure(error));
      }
      return this.run(true).catch((err) => this.crashed(err));
    })();
    return this.done;
  }

  /**
   * After RecoveryService.apply (doc 03 §5), make every non-terminal task runnable again so none is
   * stranded (the loop only launches `queued` tasks):
   *   retry_pending (restart_stage)      → queued; attempt kept when the task was only `assigned` when
   *                                        interrupted (nothing ran), else attempt+1 (D6); over budget ⇒ failed
   *   verifying (rerun_verification)     → retry_pending → queued (attempt+1): the RepairExecution to
   *                                        re-verify can't be read back without StateStore.readArtifact
   *                                        (proposal), so the stage restarts, which doc 03 §5 also uses
   *                                        when the patch can't be matched
   *   accepted without a PR              → published now (crash between `accepted` and the PR); apply has
   *                                        already linked the PR if one exists, and PrService dedupes
   *   other terminal states              → untouched
   *   interrupted / assigned / running   → left over by apply: awaiting_human_review (never guessed)
   */
  private async continueRecoveredTasks(record: RecoveryRecord): Promise<void> {
    const { runId, sm, bus } = this.d;
    const actions = new Map(record.toResume.map((r) => [r.taskId, r.action]));
    const state = await this.load();
    for (const t of Object.values(state.tasks)) {
      const action = actions.get(t.taskId);
      try {
        if (t.state === 'retry_pending') {
          await this.requeueRecovered(t, (await this.stateBeforeInterrupt(t.taskId)) === 'assigned');
        } else if (t.state === 'verifying') {
          await sm.transition(runId, t.taskId, 'retry_pending', { reason: action ?? 'rerun_verification' });
          await this.requeueRecovered(await this.task(t.taskId), false);
        } else if (t.state === 'interrupted' || t.state === 'assigned' || t.state === 'running') {
          if (t.state !== 'interrupted') {
            await sm.transition(runId, t.taskId, 'interrupted', { reason: 'not_reconciled_by_recovery' });
          }
          await sm.transition(runId, t.taskId, 'awaiting_human_review', {
            reason: 'not_reconciled_by_recovery',
          });
        } else if (t.state === 'accepted' && !t.pullRequest && !this.stopReason) {
          await this.publishRecovered(t);
        }
      } catch (err) {
        await bus.emit({
          runId,
          type: 'recovery.failed',
          taskId: t.taskId,
          status: 'failed',
          error: toNightGuardError(err, 'RECOVERY_UNSAFE', C, 'continueRecoveredTasks', {
            runId,
            taskId: t.taskId,
          }),
          data: { state: t.state, action: action ?? null },
        });
      }
    }
  }

  /** A task accepted before a crash whose PR was never created. A failure is recorded, never swallowed. */
  private async publishRecovered(t: Task): Promise<void> {
    const { runId } = this.d;
    let result: VerificationResult | undefined;
    let readError: unknown;
    try {
      if (t.lastExecutionId) result = await this.d.verificationResults?.read(runId, t.lastExecutionId);
    } catch (err) {
      readError = err;
    }
    // Only the result of the execution that accepted this task may be published.
    const matches =
      result?.decision === 'accepted' &&
      result.taskId === t.taskId &&
      result.executionId === t.lastExecutionId;
    if (t.workspace && result && matches) return this.publish(t, t.workspace, result);
    const why = !this.d.verificationResults
      ? 'no VerificationResultReader is configured'
      : !t.workspace
        ? 'the task has no workspace'
        : readError !== undefined
          ? `reading its VerificationResult failed: ${readError instanceof Error ? readError.message : String(readError)}`
          : !result
            ? `no VerificationResult is stored for ${t.lastExecutionId ?? 'the task'}`
            : `the stored VerificationResult (${result.decision}, ${result.taskId}, ${result.executionId}) is not the accepted result of ${String(t.lastExecutionId)}`;
    const error = makeError(
      'PR_CREATE_FAILED',
      `task was accepted before the crash but its PR cannot be created: ${why}`,
      C,
      'publishRecovered',
      { runId, taskId: t.taskId, ...(readError !== undefined ? { cause: readError } : {}) },
    );
    await this.recordPublish(t.taskId, fail(error));
  }

  /**
   * F45 on resume: a prerequisite may have ended `failed` / `awaiting_human_review` during recovery, or just
   * before the crash. Its dependents were not skipped then (the graph is only rebuilt when the loop starts).
   */
  private async skipDoomedDependents(state: RunState): Promise<void> {
    for (const t of Object.values(state.tasks)) {
      if (isTerminal(t.state)) await this.afterTerminal(t.taskId, t.state);
    }
  }

  /**
   * True when the resumed run must discover again now: its last discovery cycle was cut short by the crash
   * or a stop, or no cycle ever finished. A cycle still recorded `running` belongs to the dead process and
   * is closed as `interrupted`. Tasks it already registered are linked, not duplicated (TaskRegistry).
   */
  private async discoveryCutShort(state: RunState): Promise<boolean> {
    const cycles = Object.values(state.discoveries).sort((a, b) => a.cycle - b.cycle);
    if (cycles.some((c) => c.state === 'running')) {
      await this.d.store.update(this.d.runId, (s) => {
        for (const c of Object.values(s.discoveries)) {
          if (c.state !== 'running') continue;
          c.state = 'interrupted';
          c.endedAt = new Date(this.now()).toISOString();
        }
      });
    }
    const last = cycles.at(-1)?.state;
    return last === 'running' || last === 'interrupted' || !cycles.some((c) => c.state === 'completed');
  }

  private async requeueRecovered(t: Task, keepAttempt: boolean): Promise<void> {
    const { runId, sm } = this.d;
    if (!keepAttempt && t.attempt >= t.maxAttempts) {
      await sm.transition(runId, t.taskId, 'failed', { reason: 'retries_exhausted' });
      return this.afterTerminal(t.taskId, 'failed');
    }
    await sm.transition(runId, t.taskId, 'queued', { keepAttempt, reason: 'resumed' });
  }

  /** The state a task left when it was last interrupted (from the persisted event log). */
  private async stateBeforeInterrupt(taskId: TaskId): Promise<string | undefined> {
    let from: string | undefined;
    for await (const e of this.d.store.readEvents(this.d.runId)) {
      if (e.type === 'task.state_changed' && e.taskId === taskId && e.data.to === 'interrupted') {
        from = String(e.data.from);
      }
    }
    return from;
  }

  /**
   * The run loop itself threw (a persistence error, a broken invariant such as the F43 guard): stop
   * launching, cancel active work (it ends `interrupted` through the normal stop path, so nothing stays
   * `running`), then end the session `failed`. If even that cannot be persisted, the outcome is still
   * `failed`, never `running`, and the error is returned to the caller.
   */
  private async crashed(err: unknown): Promise<EngineOutcome> {
    const error = toNightGuardError(err, 'AGENT_RUN_FAILED', C, 'run', { runId: this.d.runId });
    if (!this.stopReason) this.stopReason = `crashed: ${error.code}`;
    if (!this.controller.signal.aborted) this.controller.abort(new Error(`shutdown: ${error.message}`));
    this.crashError = error;
    try {
      return await this.finish({ state: 'failed', reason: `crashed: ${error.code}: ${error.message}` });
    } catch {
      await Promise.race([
        Promise.allSettled([...this.active.values()]),
        sleep(this.d.shutdownGraceMs ?? SHUTDOWN_GRACE_MS),
      ]);
      return { state: 'failed', reason: `crashed: ${error.code}: ${error.message}` };
    }
  }

  /** The error that ended the run, when the loop crashed. */
  get crashError(): NightGuardError | null {
    return this.crashErr;
  }
  private set crashError(e: NightGuardError | null) {
    this.crashErr = e;
  }

  /**
   * F77/F46: no task may stay `assigned` / `running` / `verifying` after the session ended. That covers a
   * stage that ignored the abort past the shutdown grace, and a task whose own crash handling could not
   * be persisted. Each is marked `interrupted` (recovery resumes it); a transient store error is retried.
   * Whatever an abandoned stage does later cannot advance the task (§9 has no edge out of `interrupted`
   * without recovery). Returns the tasks it found active, and whether each could be marked.
   */
  private async interruptAbandoned(): Promise<{ taskId: TaskId; saved: boolean }[]> {
    const { runId, sm } = this.d;
    const found: { taskId: TaskId; saved: boolean }[] = [];
    const tasks = Object.values((await this.load()).tasks);
    for (const { taskId } of tasks.filter((t) => ACTIVE_STATES.includes(t.state))) {
      const reason = this.active.has(taskId) ? 'shutdown_grace_expired' : 'unfinished_at_end_of_run';
      let saved = false;
      for (let i = 0; i < INTERRUPT_TRIES && !saved; i++) {
        if (i > 0) await sleep(50 * i);
        try {
          if (ACTIVE_STATES.includes((await this.task(taskId)).state))
            await sm.transition(runId, taskId, 'interrupted', { reason });
          saved = true;
        } catch {
          // retried; reported by unfinishedError() when it never succeeds
        }
      }
      found.push({ taskId, saved });
    }
    return found;
  }

  /**
   * A run may only end `completed` when nothing was lost: tasks found still active, or `retry_pending` /
   * `rejected` / `queued` with nothing left to move them, mean a stage or the store failed on the way.
   * Work left over on purpose is fine: a time limit, the task budget, or an agent that is unavailable.
   */
  private async unfinishedError(
    outcome: EngineOutcome,
    abandoned: { taskId: TaskId; saved: boolean }[],
  ): Promise<NightGuardError | null> {
    const lost = new Set(abandoned.filter((a) => !a.saved).map((a) => a.taskId));
    if (outcome.state === 'completed' && outcome.reason === 'idle') {
      for (const a of abandoned) lost.add(a.taskId);
      const queuedOnPurpose =
        this.startedIds.size >= this.d.limits.maxTasksPerRun || this.waitingForAgent.size > 0;
      for (const t of Object.values((await this.load()).tasks)) {
        if (t.state === 'retry_pending' || t.state === 'rejected') lost.add(t.taskId);
        if (t.state === 'queued' && !queuedOnPurpose) lost.add(t.taskId);
      }
    }
    if (lost.size === 0) return null;
    return makeError(
      'AGENT_RUN_FAILED',
      `run ended with ${lost.size} unfinished task(s): ${[...lost].join(', ')}`,
      C,
      'finish',
      { runId: this.d.runId, details: { taskIds: [...lost] } },
    );
  }

  /** Stop launching, cancel running work (it ends `interrupted`), then finish. Idempotent. */
  async requestStop(reason: string): Promise<EngineOutcome | null> {
    if (!this.stopReason) {
      this.stopReason = reason;
      this.controller.abort(new Error(`shutdown: ${reason}`));
      this.wake();
    }
    return this.done;
  }

  // ------------------------------------------------------------------ main loop
  private async run(resuming: boolean): Promise<EngineOutcome> {
    const { runId, limits } = this.d;
    // F78: measured from when this engine starts working, not from session.startedAt: a resumed run and a
    // run that waited for --start-at both get the full window (proposal C20).
    const deadline = this.now() + limits.maxDurationMinutes * 60_000;
    await this.setSessionState('running');
    await this.d.store.update(runId, (s) => {
      if (!s.workflows.some((w) => w.kind === 'tech_debt')) {
        for (const kind of this.session.options.workflows) {
          if (s.workflows.some((w) => w.kind === kind)) continue; // already handled by runSession
          s.workflows.push({
            workflowId: `${runId}:${kind}`,
            runId,
            kind,
            state: kind === 'tech_debt' ? 'running' : 'skipped', // other workflows belong to other owners' modules
            taskIds: [],
          });
        }
      }
    });

    let state = await this.load();
    this.cycle = Object.keys(state.discoveries).length;
    this.graph.add(Object.values(state.tasks));

    if (resuming) await this.skipDoomedDependents(state);
    if (!resuming || (await this.discoveryCutShort(state))) {
      let first = await this.discover();
      // Everything depends on the first discovery, and a model may miss a tool call or a service may be busy.
      for (
        let n = 1;
        !first && !this.stopReason && this.lastDiscoveryRetryable && n < limits.maxAttempts;
        n++
      ) {
        await this.waitForChange(this.d.discoveryRetryMs ?? DISCOVERY_RETRY_MS);
        if (!this.stopReason) first = await this.discover();
      }
      if (!first && Object.keys((await this.load()).tasks).length === 0 && !this.stopReason) {
        return this.finish({ state: 'failed', reason: 'initial discovery failed' });
      }
    }
    if (this.session.options.dryRun && !this.stopReason) {
      // Plan only (matrix §7.3): the tasks and plans are recorded, and nothing is repaired.
      for (const t of Object.values((await this.load()).tasks))
        if (t.state === 'queued')
          await this.d.sm.transition(runId, t.taskId, 'skipped', { reason: 'dry_run' });
      return this.finish({ state: 'completed', reason: 'dry_run' });
    }
    let nextDiscovery = this.now() + limits.rediscoverEveryMinutes * 60_000;

    while (!this.stopReason) {
      if (this.now() >= deadline) {
        await this.limitExceeded('maxDurationMinutes', limits.maxDurationMinutes);
        this.stopReason = 'max_duration';
        this.controller.abort(new Error('shutdown: max_duration'));
        break;
      }
      if (this.paused) {
        const cp = await this.d.store.writeCheckpoint(runId, 'periodic');
        if (cp.ok) this.paused = null;
      }
      state = await this.load();
      const states = this.states(state);
      if (!this.paused) this.launchReady(state, states);

      const budgetSpent = this.startedIds.size >= limits.maxTasksPerRun;
      // Ready tasks that can never start (task budget spent) do not keep the run alive.
      // ...nor do tasks waiting for an agent that is still unavailable (F40).
      const launchable = this.graph
        .ready(this.states(await this.load()))
        .filter((id) => !budgetSpent || this.startedIds.has(id))
        .filter((id) => !this.stillWaitingForAgent(id));
      const idle = this.active.size === 0 && this.retryTimers.size === 0 && launchable.length === 0;
      if (idle && (budgetSpent || limits.stopWhenIdle)) break;
      if (this.now() >= nextDiscovery && !budgetSpent) {
        await this.discover();
        nextDiscovery = this.now() + limits.rediscoverEveryMinutes * 60_000;
        continue;
      }
      const tick = Math.max(
        10,
        Math.min(
          this.d.tickMs ?? TICK_MS,
          deadline - this.now(),
          idle ? nextDiscovery - this.now() : Infinity,
        ),
      );
      await this.waitForChange(tick);
    }
    return this.finish({
      state: this.stopReason && this.stopReason !== 'max_duration' ? 'stopped' : 'completed',
      reason: this.stopReason ?? 'idle',
    });
  }

  private launchReady(state: RunState, states: Record<TaskId, TaskState>): void {
    const { limits } = this.d;
    const ready = this.graph
      .ready(states)
      .filter((id) => !this.active.has(id))
      .filter((id) => !this.stillWaitingForAgent(id))
      .map((id) => state.tasks[id] as Task)
      .sort((a, b) => b.score - a.score);
    while (this.active.size < limits.maxConcurrentTasks && ready.length > 0) {
      const next = ready[0] as Task;
      if (!this.startedIds.has(next.taskId) && this.startedIds.size >= limits.maxTasksPerRun) {
        if (!this.budgetReported) {
          this.budgetReported = true;
          void this.limitExceeded('maxTasksPerRun', limits.maxTasksPerRun);
        }
        return;
      }
      const task = ready.shift() as Task;
      this.graph.assertReady(task.taskId, states); // F43: never start a task with unmet dependencies
      const firstLaunch = !this.startedIds.has(task.taskId);
      this.startedIds.add(task.taskId); // F78: counts distinct tasks, retries do not consume budget
      const p = this.runTask(task.taskId, firstLaunch)
        .catch((err) => this.recoverFromCrash(task.taskId, err))
        .finally(() => {
          this.active.delete(task.taskId);
          this.wake();
        });
      this.active.set(task.taskId, p);
      this.maxConcurrentObserved = Math.max(this.maxConcurrentObserved, this.active.size);
    }
  }

  private waitForChange(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const t = setTimeout(done, ms);
      function done() {
        clearTimeout(t);
        resolve();
      }
      this.wake = done;
    });
  }

  // ------------------------------------------------------------------ discovery (D1)
  /** One discovery cycle; anything it throws ends the cycle `failed` (or `interrupted`), never `running`. */
  private async discover(): Promise<boolean> {
    try {
      return await this.discoverCycle();
    } catch (err) {
      const dt = discoveryTaskIdOf(this.d.runId, Math.max(1, this.cycle));
      const error = toNightGuardError(err, 'AGENT_RUN_FAILED', C, 'discover', {
        runId: this.d.runId,
        details: { thrown: true },
      });
      await this.d.tracker.end('scout', dt).catch(() => undefined);
      await this.d.tracker.end('planner', dt).catch(() => undefined);
      return this.endDiscovery(dt, 'failed', [], [], error);
    }
  }

  private async discoverCycle(): Promise<boolean> {
    const { runId, bus, store, handoffs, limits } = this.d;
    this.cycle += 1;
    const dt = discoveryTaskIdOf(runId, this.cycle);
    const executionId = executionIdOf(dt, 1, 'discover');
    const startedAt = new Date(this.now()).toISOString();
    await store.update(runId, (s) => {
      s.discoveries[dt] = {
        discoveryTaskId: dt,
        runId,
        cycle: this.cycle,
        state: 'running',
        startedAt,
        createdTaskIds: [],
        linkedTaskIds: [],
      };
    });
    await bus.emit({
      runId,
      type: 'discovery.started',
      taskId: dt,
      executionId,
      status: 'started',
      data: { cycle: this.cycle },
    });
    handoffs.openExecution(executionId);
    const ctx = this.ctx(dt, 1, executionId);
    const result = await this.d.stages.discover.run(
      {
        ...this.d.discoverInputs,
        repositoryId: this.session.repositoryId,
        baseSha: this.session.baseSha,
        discoveryTaskId: dt,
        maxAttempts: limits.maxAttempts,
      },
      ctx,
    );
    if (!result.ok) return this.endDiscovery(dt, 'failed', [], [], result.error);

    // scout → planner (native Omega handoff, or host-side when the model did not hand off)
    const scoutMsg = await handoffs.send({
      runId,
      taskId: dt,
      correlationId: executionId,
      from: 'scout',
      to: 'planner',
      type: 'stage_output',
      payload: result.value.scout,
    });
    if (!scoutMsg.ok) return this.endDiscovery(dt, 'failed', [], [], scoutMsg.error);
    const h = await handoffs.handoff(scoutMsg.value, result.value.plannerHandoff);
    if (!h.ok) return this.endDiscovery(dt, 'failed', [], [], h.error);
    await handoffs.ack(h.value, runId, executionId);

    // planner → repair: register tasks (Deeraj's TaskRegistry dedups and inserts), plans, same-file deps
    const state = await this.load();
    const plans: Record<TaskId, Pick<RepairPlan, 'files'>> = {};
    for (const p of Object.values(state.plans)) plans[p.taskId] = p;
    for (const { plan } of result.value.planner.plans) plans[plan.taskId] = plan;
    const ranks = new Map<TaskId, number>();
    Object.values(state.tasks).forEach((t) => ranks.set(t.taskId, -1_000_000 + Math.round(-t.score))); // existing first
    const candidates = result.value.planner.plans.map(({ task }, i) => {
      ranks.set(task.taskId, i);
      return { ...task, discoveryTaskId: dt, maxAttempts: Math.min(task.maxAttempts, limits.maxAttempts) };
    });
    // A rediscovered issue has the same (deterministic) taskId as the task already in the run: list it once,
    // as the candidate, or a still-active task would be registered and linked twice in this cycle.
    const candidateIds = new Set(candidates.map((c) => c.taskId));
    const withDeps = TaskGraph.withSameFileDependencies(
      [
        ...Object.values(state.tasks).filter((t) => !isTerminal(t.state) && !candidateIds.has(t.taskId)),
        ...candidates,
      ],
      plans,
      (id) => ranks.get(id) ?? 0,
    ).filter((t) => candidateIds.has(t.taskId));

    const created: TaskId[] = [];
    const linked: TaskId[] = [];
    for (const task of withDeps) {
      const plan = result.value.planner.plans.find((p) => p.task.taskId === task.taskId)?.plan as RepairPlan;
      const decision = await this.d.registry.upsert(runId, task);
      if (decision.action !== 'created') {
        linked.push(decision.taskId);
        continue;
      }
      created.push(task.taskId);
      await store.update(runId, (s) => {
        s.plans[plan.planId] = plan;
        const issue = result.value.planner.issues.find((i) => i.issueId === plan.issueId);
        if (issue) s.issues[issue.issueId] = issue;
        const t = s.tasks[task.taskId];
        if (t) {
          t.planId = plan.planId;
          t.discoveryTaskId = dt;
          t.dependsOn = task.dependsOn;
        }
        const wf = s.workflows.find((w) => w.kind === 'tech_debt');
        if (wf && !wf.taskIds.includes(task.taskId)) wf.taskIds.push(task.taskId);
      });
      const added = this.graph.add([task]);
      if (!added.ok) {
        await this.d.sm.transition(runId, task.taskId, 'skipped', {
          reason: 'TASK_DEPENDENCY_CYCLE',
          error: added.error,
        });
        continue;
      }
      const planExec = executionIdOf(task.taskId, 1, 'plan');
      handoffs.openExecution(planExec);
      const msg = await handoffs.send({
        runId,
        taskId: task.taskId,
        correlationId: planExec,
        from: 'planner',
        to: 'repair',
        type: 'stage_output',
        payload: { plan, discoveryTaskId: dt },
      });
      if (msg.ok) {
        const ho = await handoffs.handoff(msg.value, 'host');
        if (ho.ok) this.lastHandoff.set(task.taskId, ho.value);
      }
    }
    await store.writeCheckpoint(runId, 'planning_completed');
    return this.endDiscovery(dt, 'completed', created, linked);
  }

  private async endDiscovery(
    dt: string,
    requested: 'completed' | 'failed',
    created: TaskId[],
    linked: TaskId[],
    error?: NightGuardError,
  ): Promise<boolean> {
    // A discovery cut short by a stop request is `interrupted`, not `failed` (DiscoveryCycle.state).
    const state: 'completed' | 'failed' | 'interrupted' =
      requested === 'failed' && this.stopReason ? 'interrupted' : requested;
    this.lastDiscoveryRetryable = error?.retryable ?? false;
    const { runId, store, bus } = this.d;
    await store.update(runId, (s) => {
      const c = s.discoveries[dt];
      if (!c) return;
      c.state = state;
      c.endedAt = new Date(this.now()).toISOString();
      c.createdTaskIds = created;
      c.linkedTaskIds = linked;
      if (error) c.error = error;
    });
    await bus.emit({
      runId,
      type: 'discovery.completed',
      taskId: dt,
      status: state === 'completed' ? 'succeeded' : state === 'interrupted' ? 'info' : 'failed',
      ...(error ? { error } : {}),
      data: { cycle: this.cycle, state, created: created.length, linked: linked.length },
    });
    return state === 'completed';
  }

  // ------------------------------------------------------------------ one task
  private async runTask(taskId: TaskId, firstLaunch = false): Promise<void> {
    const { runId, sm, bus, handoffs, tracker, store } = this.d;
    let task = await this.task(taskId);
    const blocked = this.graph.blockedBy(taskId, this.states(await this.load()));
    if (blocked.length > 0) {
      // F43: guarded assertion — never start a task with unmet dependencies.
      throw new NightGuardFailure(
        makeError(
          'ILLEGAL_STATE',
          `task ${taskId} has unmet dependencies: ${blocked.join(', ')}`,
          C,
          'runTask',
          { runId, taskId },
        ),
      );
    }
    const plan = await this.plan(task);
    if (!plan) {
      await sm.transition(runId, taskId, 'skipped', { reason: 'INSUFFICIENT_CONTEXT' });
      return this.afterTerminal(taskId, 'skipped');
    }
    const assigned = await this.d.dispatcher.dispatch(task, 'repair');
    if (!assigned.ok) {
      // F40: the task stays queued. A task that never started gives its budget slot back (F78), and the
      // failure is reported once per waiting period, not on every tick.
      if (firstLaunch) this.startedIds.delete(taskId);
      const agentId = this.d.dispatcher.agentFor(task.kind, 'repair');
      const newlyWaiting = !this.waitingForAgent.has(taskId);
      if (assigned.error.code === 'AGENT_UNAVAILABLE' && agentId) this.waitingForAgent.set(taskId, agentId);
      if (newlyWaiting) {
        await bus.emit({
          runId,
          type: 'task.handoff_failed',
          taskId,
          status: 'failed',
          error: assigned.error,
          data: { from: 'planner', to: 'repair', reason: assigned.error.code },
        });
      }
      return;
    }
    this.waitingForAgent.delete(taskId);
    this.recordAssignment(assigned.value);
    const repairExec = assigned.value.executionId;
    task = await sm.transition(runId, taskId, 'running', { stage: 'repair', executionId: repairExec });
    await bus.emit({
      runId,
      type: 'task.started',
      taskId,
      agentId: 'repair',
      executionId: repairExec,
      status: 'started',
      data: { stage: 'repair', attempt: task.attempt },
    });
    const prior = this.lastHandoff.get(taskId);
    if (prior) await handoffs.ack(prior, runId, repairExec);
    handoffs.openExecution(repairExec);

    // ---- repair
    await tracker.begin('repair', taskId);
    const startedAt = new Date(this.now()).toISOString();
    const repaired = await this.runStage('repair', taskId, () =>
      this.d.stages.repair.run(
        { task, plan, baseSha: this.session.baseSha },
        this.ctx(taskId, task.attempt, repairExec),
      ),
    ).finally(() => tracker.end('repair', taskId));
    if (this.stopReason) return this.interrupt(taskId, 'repair');
    if (!repaired.ok) return this.failed(task, repaired.error, 'repair', repairExec);
    const { execution, workspace } = repaired.value;
    await store.update(runId, (s) => {
      const t = s.tasks[taskId];
      if (t) t.workspace = workspace;
    });
    await store.appendHistory({
      runId,
      taskId,
      issueId: task.issueId,
      attempt: task.attempt,
      stage: 'repair',
      executionId: repairExec,
      status: execution.status,
      startedAt,
      endedAt: new Date(this.now()).toISOString(),
      ...(execution.changeSet ? { changedFiles: execution.changeSet.files.map((f) => f.path) } : {}),
      ...(execution.error ? { error: execution.error } : {}),
    });
    if (execution.status === 'cancelled' || execution.status === 'interrupted')
      return this.interrupt(taskId, 'repair');
    if (
      execution.status === 'no_change' ||
      (execution.status === 'succeeded' && !execution.changeSet?.files.length)
    ) {
      await sm.transition(runId, taskId, 'failed', { reason: 'no_change', executionId: repairExec });
      return this.finished(taskId, 'repair', 'failed');
    }
    if (execution.status !== 'succeeded') {
      const err =
        execution.error ??
        makeError(
          execution.status === 'timed_out' ? 'TIRION_TIMEOUT' : 'TIRION_FAILED',
          `repair ${execution.status}`,
          C,
          'repair',
          { runId, taskId },
        );
      return this.failed(task, err, 'repair', repairExec);
    }
    const out = await handoffs.send({
      runId,
      taskId,
      correlationId: repairExec,
      from: 'repair',
      to: 'verifier',
      type: 'stage_output',
      payload: { execution },
    });
    const ho = out.ok ? await handoffs.handoff(out.value, 'host') : out;
    if (!ho.ok) return this.failed(task, ho.error, 'repair', repairExec);

    // ---- verify: F40 — the verifier is dispatched (availability checked, task.assigned) before verifying.
    const verifierAssigned = await this.d.dispatcher.dispatch(await this.task(taskId), 'verify');
    if (!verifierAssigned.ok) {
      return this.failed(
        task,
        verifierAssigned.error,
        'verify',
        executionIdOf(taskId, task.attempt, 'verify'),
      );
    }
    let verifyAssignment = verifierAssigned.value;
    this.recordAssignment(verifyAssignment);
    const verifyExec = verifyAssignment.executionId;
    task = await sm.transition(runId, taskId, 'verifying', { stage: 'verify', executionId: verifyExec });
    await handoffs.ack(ho.value, runId, verifyExec);
    await tracker.begin('verifier', taskId);
    const verifyCtx: StageContext = {
      ...this.ctx(taskId, task.attempt, verifyExec),
      onOmegaRun: (omegaRunId) => {
        verifyAssignment = this.d.dispatcher.bindOmegaRun(verifyAssignment, omegaRunId);
        this.recordAssignment(verifyAssignment);
      },
    };
    const verified = await this.runStage('verify', taskId, () =>
      this.d.stages.verify.run({ execution, plan, workspace }, verifyCtx),
    ).finally(() => tracker.end('verifier', taskId));
    if (this.stopReason) return this.interrupt(taskId, 'verify');
    if (!verified.ok) return this.failed(task, verified.error, 'verify', verifyExec);
    const result = verified.value;
    await store.appendHistory({
      runId,
      taskId,
      issueId: task.issueId,
      attempt: task.attempt,
      stage: 'verify',
      executionId: verifyExec,
      status: result.decision,
      startedAt,
      endedAt: new Date(this.now()).toISOString(),
      verification: { decision: result.decision, reasons: result.reasons },
    });
    await this.toReporter(taskId, verifyExec, result, verifyAssignment.omegaRunId);

    if (result.decision === 'rejected') {
      task = await sm.transition(runId, taskId, 'rejected', {
        reason: result.reasons[0] ?? 'rejected',
        verification: result,
        executionId: verifyExec,
      });
      if (task.attempt < task.maxAttempts) {
        await sm.transition(runId, taskId, 'retry_pending', { reason: result.reasons[0] ?? 'rejected' });
        await bus.emit({
          runId,
          type: 'retry.scheduled',
          taskId,
          status: 'info',
          data: {
            attempt: task.attempt,
            nextAttempt: task.attempt + 1,
            delayMs: 0,
            reason: 'verification_rejected',
          },
        });
        this.scheduleRequeue(taskId, 0);
        return this.finished(taskId, 'verify', 'retry_pending');
      }
      await bus.emit({
        runId,
        type: 'retry.exhausted',
        taskId,
        status: 'failed',
        data: { attempt: task.attempt, maxAttempts: task.maxAttempts },
      });
      await sm.transition(runId, taskId, 'failed', { reason: 'retries_exhausted', verification: result });
      return this.finished(taskId, 'verify', 'failed');
    }

    task = await sm.transition(runId, taskId, 'accepted', { verification: result, executionId: verifyExec });
    // ---- publish (task is accepted: PrService guard, doc 03 §2). A PR failure never un-accepts the repair;
    // it is recorded on the task with one `pr.failed` event (C23) and reconciled by recovery (`reconcile_pr`).
    await this.publish(task, workspace, result);
    return this.finished(taskId, 'publish', 'accepted');
  }

  private async publish(task: Task, workspace: Workspace, verification: VerificationResult): Promise<void> {
    const { taskId } = task;
    const pub = await this.runStage('publish', taskId, () =>
      this.d.stages.publish.run(
        {
          task,
          workspace,
          verification,
          commitMessage: `fix(nightguard): ${task.title} [${taskId}]`, // matrix §6.3
        },
        this.ctx(taskId, task.attempt, executionIdOf(taskId, task.attempt, 'publish')),
      ),
    );
    await this.recordPublish(taskId, pub);
  }

  /** C23: whatever kept an accepted repair from being published, it is one error code and one event. */
  private async recordPublish(taskId: TaskId, pub: Result<PullRequestRef | null>): Promise<void> {
    const { runId } = this.d;
    const error =
      pub.ok || pub.error.code === 'PR_CREATE_FAILED'
        ? undefined
        : makeError('PR_CREATE_FAILED', pub.error.message, pub.error.component, pub.error.operation, {
            runId,
            taskId,
            details: { ...pub.error.details, code: pub.error.code },
          });
    await this.d.store.update(runId, (s) => {
      const t = s.tasks[taskId];
      if (!t) return;
      if (!pub.ok) {
        t.lastError = error ?? pub.error;
        return;
      }
      if (pub.value) t.pullRequest = pub.value;
      if (t.lastError?.code === 'PR_CREATE_FAILED') delete t.lastError; // set by an earlier failed attempt
    });
    if (!pub.ok)
      await this.d.bus.emit({
        runId,
        type: 'pr.failed',
        taskId,
        status: 'failed',
        error: error ?? pub.error,
        data: {},
      });
  }

  /**
   * F46: a stage executor that throws (instead of returning a failed Result) is converted into an
   * AGENT_RUN_FAILED Result, so it takes the normal AgentFailureHandler path (retry / failed).
   */
  private async runStage<T>(
    stage: 'repair' | 'verify' | 'publish',
    taskId: TaskId,
    run: () => Promise<Result<T>>,
  ): Promise<Result<T>> {
    try {
      return await run();
    } catch (err) {
      return fail(
        toNightGuardError(err, 'AGENT_RUN_FAILED', C, `${stage}.run`, {
          runId: this.d.runId,
          taskId,
          details: { thrown: true, stage },
        }),
      );
    }
  }

  /**
   * F46 safety net for an exception anywhere else in runTask (e.g. a persistence error between stages).
   * A task left in an active state goes through AgentFailureHandler (or `interrupted` when stopping),
   * so no task is ever left in `assigned` / `running` / `verifying` by an exception.
   */
  private async recoverFromCrash(taskId: TaskId, err: unknown): Promise<void> {
    const { runId, sm, bus } = this.d;
    const error = toNightGuardError(err, 'AGENT_RUN_FAILED', C, 'runTask', {
      runId,
      taskId,
      details: { thrown: true },
    });
    try {
      const t = await this.task(taskId);
      if (t.state === 'retry_pending' && !this.retryTimers.has(taskId) && !this.stopReason) {
        this.scheduleRequeue(taskId, 0); // the crash happened after the retry decision
        return;
      }
      if (t.state !== 'assigned' && t.state !== 'running' && t.state !== 'verifying') {
        await bus.emit({
          runId,
          type: 'agent.failed',
          taskId,
          status: 'failed',
          error,
          data: { agentId: 'none', stage: t.stage },
        });
        return;
      }
      const stage = t.state === 'verifying' ? 'verify' : 'repair';
      if (this.stopReason) return await this.interrupt(taskId, stage);
      // assigned has no failure edge in §9: the stage was about to start, so record it as started first.
      if (t.state === 'assigned') await sm.transition(runId, taskId, 'running', { stage: 'repair' });
      await this.failed(
        await this.task(taskId),
        error,
        stage,
        t.lastExecutionId ?? executionIdOf(taskId, t.attempt, stage),
      );
    } catch (inner) {
      // Persistence itself is failing: report both errors; recovery (Deeraj) reconciles the task on resume.
      await bus
        .emit({
          runId,
          type: 'agent.failed',
          taskId,
          status: 'failed',
          error,
          data: {
            agentId: 'none',
            stage: 'unknown',
            recoveryError: inner instanceof Error ? inner.message : String(inner),
          },
        })
        .catch(() => undefined);
    }
  }

  private async toReporter(
    taskId: TaskId,
    verifyExec: string,
    result: VerificationResult,
    omegaRunId?: string,
  ): Promise<void> {
    const msg = await this.d.handoffs.send({
      runId: this.d.runId,
      taskId,
      correlationId: verifyExec,
      from: 'verifier',
      to: 'reporter',
      type: 'stage_output',
      payload: {
        decision: result.decision,
        reasons: result.reasons,
        executionId: result.executionId,
        ...(omegaRunId ? { omegaRunId } : {}), // persisted with the stage output (F40)
      },
    });
    if (msg.ok) await this.d.handoffs.handoff(msg.value, 'host');
  }

  private async failed(
    task: Task,
    error: NightGuardError,
    stage: 'repair' | 'verify',
    executionId: string,
  ): Promise<void> {
    if (this.stopReason) return this.interrupt(task.taskId, stage);
    const current = await this.task(task.taskId);
    const outcome = await this.d.failures.handle(
      current,
      error,
      stage,
      stage === 'repair' ? 'repair' : 'verifier',
      executionId,
    );
    if (outcome.state === 'retry_pending') this.scheduleRequeue(task.taskId, outcome.retryAfterMs ?? 0);
    return this.finished(task.taskId, stage, outcome.state);
  }

  private async interrupt(taskId: TaskId, stage: 'repair' | 'verify'): Promise<void> {
    const t = await this.task(taskId);
    if (t.state === 'assigned' || t.state === 'running' || t.state === 'verifying') {
      await this.d.sm.transition(this.d.runId, taskId, 'interrupted', { reason: 'shutdown' });
    }
    await this.finished(taskId, stage, 'interrupted');
  }

  private async finished(
    taskId: TaskId,
    stage: 'repair' | 'verify' | 'publish',
    state: TaskState,
  ): Promise<void> {
    await this.d.bus.emit({
      runId: this.d.runId,
      type: 'task.finished',
      taskId,
      status: state === 'accepted' ? 'succeeded' : 'info',
      data: { stage, state },
    });
    if (isTerminal(state)) await this.afterTerminal(taskId, state);
  }

  /** F45: a non-accepted terminal state skips dependents that required `accepted`. */
  private async afterTerminal(taskId: TaskId, state: TaskState): Promise<void> {
    const doomed = this.graph.onTerminal(taskId, state);
    if (doomed.length === 0) return;
    const s = await this.load();
    for (const id of doomed) {
      if (s.tasks[id]?.state === 'queued') {
        await this.d.sm.transition(this.d.runId, id, 'skipped', { reason: 'DEPENDENCY_FAILED' });
      }
    }
  }

  private scheduleRequeue(taskId: TaskId, delayMs: number): void {
    const t = setTimeout(
      () => {
        // The entry stays until the requeue is persisted: the loop treats "no active task and no retry
        // timer" as idle, and would end the run while this task is still `retry_pending`.
        const settled = () => {
          if (this.retryTimers.get(taskId) === t) this.retryTimers.delete(taskId);
        };
        if (this.stopReason) return settled(); // stays retry_pending; recovery resumes it
        void this.d.sm
          .transition(this.d.runId, taskId, 'queued', {})
          .catch(async (err) => {
            const error = toNightGuardError(err, 'ILLEGAL_TRANSITION', C, 'requeue', {
              runId: this.d.runId,
              taskId,
            });
            await this.d.sm
              .transition(this.d.runId, taskId, 'failed', { reason: 'retries_exhausted', error })
              .catch(() => undefined);
          })
          .finally(() => {
            settled();
            this.wake();
          });
      },
      Math.max(0, delayMs),
    );
    this.retryTimers.set(taskId, t);
  }

  // ------------------------------------------------------------------ finish
  private async finish(requested: EngineOutcome): Promise<EngineOutcome> {
    const { runId, store, bus } = this.d;
    let outcome = requested;
    for (const t of this.retryTimers.values()) clearTimeout(t);
    this.retryTimers.clear();
    if (this.active.size > 0) {
      if (!this.controller.signal.aborted) this.controller.abort(new Error(`shutdown: ${outcome.reason}`));
      await Promise.race([
        Promise.allSettled([...this.active.values()]),
        sleep(this.d.shutdownGraceMs ?? SHUTDOWN_GRACE_MS),
      ]);
    }
    const unfinished = await this.unfinishedError(outcome, await this.interruptAbandoned());
    if (unfinished) {
      this.crashError ??= unfinished; // a crash that is already known is the better explanation
      if (outcome.state !== 'failed')
        outcome = { state: 'failed', reason: `unfinished_tasks: ${unfinished.message}` };
    }
    // Reporter runs at the end of every run, including on stop (doc 01 §3.5). It is non-fatal.
    const reportExec = executionIdOf(discoveryTaskIdOf(runId, Math.max(1, this.cycle)), 1, 'report');
    await this.d.tracker
      .begin('reporter', discoveryTaskIdOf(runId, Math.max(1, this.cycle)))
      .catch(() => undefined);
    const report = await this.d.stages.report
      .run(
        {},
        {
          ...this.ctx(discoveryTaskIdOf(runId, Math.max(1, this.cycle)), 1, reportExec),
          signal: AbortSignal.timeout(this.d.limits.omegaMaxRunDurationMs),
        },
      )
      .catch((err: unknown): Result<never> =>
        fail(
          toNightGuardError(err, 'AGENT_RUN_FAILED', C, 'report.run', { runId, details: { thrown: true } }),
        ),
      );
    await this.d.tracker
      .end('reporter', discoveryTaskIdOf(runId, Math.max(1, this.cycle)))
      .catch(() => undefined);
    if (!report.ok) {
      await bus.emit({
        runId,
        type: 'agent.failed',
        agentId: 'reporter',
        status: 'failed',
        error: report.error,
        data: { agentId: 'reporter', stage: 'report' },
      });
    }
    const final = await this.load();
    const counts = this.counts(final);
    // C23: a verified repair without a pull request is not a clean success, even though the run completed.
    const unpublished = Object.values(final.tasks)
      .filter((t) => t.state === 'accepted' && !t.pullRequest && this.d.createPullRequests !== false)
      .map((t) => t.taskId);
    if (unpublished.length) outcome = { ...outcome, unpublished };
    await store.update(runId, (s) => {
      s.session.state = outcome.state;
      s.session.endedAt = new Date(this.now()).toISOString();
      for (const w of s.workflows)
        if (w.state === 'running') w.state = outcome.state === 'failed' ? 'failed' : 'completed';
    });
    await store.writeCheckpoint(runId, outcome.state === 'stopped' ? 'shutdown' : 'periodic');
    await store.flush();
    if (outcome.state === 'stopped') {
      await bus.emit({
        runId,
        type: 'session.stopped',
        status: 'info',
        data: { reason: outcome.reason, counts, ...(unpublished.length ? { unpublished } : {}) },
      });
    } else {
      await bus.emit({
        runId,
        type: 'session.completed',
        status: outcome.state === 'completed' ? 'succeeded' : 'failed',
        ...(outcome.state === 'failed' && this.crashErr ? { error: this.crashErr } : {}),
        data: {
          summary: {
            state: outcome.state,
            reason: outcome.reason,
            counts,
            ...(unpublished.length ? { unpublished } : {}),
            tasksStarted: this.startedIds.size,
            peakConcurrency: this.maxConcurrentObserved,
          },
        },
      });
    }
    return outcome;
  }

  // ------------------------------------------------------------------ helpers
  private ctx(workItemId: string, attempt: number, executionId: string): StageContext {
    return {
      runId: this.d.runId,
      workItemId,
      attempt,
      executionId,
      signal: this.controller.signal,
      emit: (e) => this.d.bus.emit(e),
    };
  }

  private async setSessionState(state: SessionState): Promise<void> {
    await this.d.store.update(this.d.runId, (s) => {
      s.session.state = state;
    });
    this.session = { ...this.session, state };
  }

  private async load(): Promise<RunState> {
    const r = await this.d.store.load(this.d.runId);
    if (!r.ok) throw new NightGuardFailure(r.error);
    return r.value;
  }

  private async task(taskId: TaskId): Promise<Task> {
    const t = (await this.load()).tasks[taskId];
    if (!t)
      throw new NightGuardFailure(
        makeError('ILLEGAL_STATE', `task ${taskId} missing from state`, C, 'task', { runId: this.d.runId }),
      );
    return t;
  }

  private async plan(task: Task): Promise<RepairPlan | undefined> {
    const s = await this.load();
    return (
      (task.planId ? s.plans[task.planId] : undefined) ??
      Object.values(s.plans).find((p) => p.taskId === task.taskId)
    );
  }

  private states(s: RunState): Record<TaskId, TaskState> {
    const out: Record<TaskId, TaskState> = {};
    for (const t of Object.values(s.tasks)) out[t.taskId] = t.state;
    return out;
  }

  private counts(s: RunState): Record<TaskState, number> {
    const c = Object.fromEntries(TASK_STATES.map((k) => [k, 0])) as Record<TaskState, number>;
    for (const t of Object.values(s.tasks)) c[t.state]++;
    return c;
  }

  private async limitExceeded(limit: string, value: unknown): Promise<void> {
    await this.d.bus.emit({
      runId: this.d.runId,
      type: 'limit.exceeded',
      status: 'info',
      data: { limit, value },
    });
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref?.());
