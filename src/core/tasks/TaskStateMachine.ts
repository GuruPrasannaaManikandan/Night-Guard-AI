/**
 * TaskStateMachine — the authoritative task lifecycle (INTEGRATION_MATRIX §9), the only writer of Task.state
 * (§3.4 rule 4). Review decisions applied (recommended, pending confirmation):
 *   D5 rejected → failed edge; rejected is never terminal.
 *   D6 only this class changes `attempt`, on retry_pending → queued, unless ctx.keepAttempt (recovery of work
 *      that never started).
 *   D7 side effects in order: validate → StateStore.update → task.state_changed → checkpoint (terminal,
 *      verifying, interrupted). A failed checkpoint is reported to `onCheckpointFailure` (the engine pauses).
 */
import type { NightGuardError, RunId, TaskId } from '../../contracts/common.js';
import type { EventBus } from '../../contracts/events.js';
import type { StateStore } from '../../contracts/persistence.js';
import type { StateReason, Task, TaskStage, TaskState } from '../../contracts/tasks.js';
import { TERMINAL_TASK_STATES } from '../../contracts/tasks.js';
import type { VerificationResult } from '../../contracts/verification.js';
import { NightGuardFailure, makeError } from '../errors.js';

export interface TransitionContext {
  reason?: StateReason;
  error?: NightGuardError;
  verification?: VerificationResult;
  recovery?: boolean;
  /** D6: recovery sets this when the interrupted work never started (doc 03 §5, `assigned` row). */
  keepAttempt?: boolean;
  stage?: TaskStage;
  executionId?: string;
}

const EDGES: Record<TaskState, readonly TaskState[]> = {
  queued: ['assigned', 'skipped', 'awaiting_human_review', 'cancelled'],
  assigned: ['running', 'interrupted', 'queued'],
  running: ['verifying', 'failed', 'retry_pending', 'interrupted', 'awaiting_human_review'],
  verifying: ['accepted', 'rejected', 'interrupted', 'retry_pending'],
  rejected: ['retry_pending', 'failed'],
  retry_pending: ['queued', 'failed'],
  interrupted: ['retry_pending', 'verifying', 'accepted', 'awaiting_human_review'],
  accepted: [],
  failed: [],
  skipped: [],
  cancelled: [],
  awaiting_human_review: [],
};

const REASON_REQUIRED: readonly TaskState[] = ['rejected', 'failed', 'skipped', 'awaiting_human_review'];
const CHECKPOINT_AFTER: readonly TaskState[] = [...TERMINAL_TASK_STATES, 'verifying', 'interrupted'];

export const isTerminal = (s: TaskState): boolean => TERMINAL_TASK_STATES.includes(s);

/** Pure legality check. `task` (when given) enables attempt-based guards. */
export function checkTransition(
  from: TaskState,
  to: TaskState,
  ctx: TransitionContext = {},
  task?: Pick<Task, 'attempt' | 'maxAttempts'>,
): string | null {
  if (!EDGES[from].includes(to)) return `${from} → ${to} is not a legal transition`;
  if (REASON_REQUIRED.includes(to) && !ctx.reason) return `${to} requires a stateReason`;
  if (to === 'accepted') {
    if (ctx.verification?.decision !== 'accepted')
      return 'accepted requires a VerificationResult with decision accepted';
    if (from === 'interrupted' && !ctx.recovery)
      return 'interrupted → accepted is only legal during recovery';
  }
  if (from === 'verifying' && to === 'rejected' && ctx.verification?.decision !== 'rejected') {
    return 'rejected requires a VerificationResult with decision rejected';
  }
  if (from === 'interrupted' && (to === 'verifying' || to === 'retry_pending') && !ctx.recovery) {
    return `interrupted → ${to} is only legal during recovery`;
  }
  if (task) {
    if (from === 'rejected' && to === 'retry_pending' && task.attempt >= task.maxAttempts) {
      return `no attempts left (${task.attempt}/${task.maxAttempts})`;
    }
    if (
      from === 'retry_pending' &&
      to === 'queued' &&
      !ctx.keepAttempt &&
      task.attempt + 1 > task.maxAttempts
    ) {
      return `attempt ${task.attempt + 1} would exceed maxAttempts ${task.maxAttempts}`;
    }
  }
  return null;
}

export interface TaskStateMachineOptions {
  store: Pick<StateStore, 'update' | 'writeCheckpoint'>;
  bus: EventBus;
  onCheckpointFailure?: (error: NightGuardError) => void;
  now?: () => Date;
}

export class TaskStateMachine {
  private readonly opts: TaskStateMachineOptions;
  constructor(opts: TaskStateMachineOptions) {
    this.opts = opts;
  }

  canTransition(from: TaskState, to: TaskState, ctx?: TransitionContext): boolean {
    return checkTransition(from, to, ctx) === null;
  }

  /** Throws NightGuardFailure(ILLEGAL_TRANSITION); nothing is persisted or emitted then. */
  async transition(runId: RunId, taskId: TaskId, to: TaskState, ctx: TransitionContext = {}): Promise<Task> {
    let from: TaskState | undefined;
    let updated: Task | undefined;
    const now = (this.opts.now ?? (() => new Date()))().toISOString();
    await this.opts.store.update(runId, (s) => {
      const task = s.tasks[taskId];
      if (!task) throw this.illegal(runId, taskId, `task ${taskId} is not in run ${runId}`);
      const problem = checkTransition(task.state, to, ctx, task);
      if (problem) throw this.illegal(runId, taskId, problem, task.state, to);
      from = task.state;
      if (from === 'retry_pending' && to === 'queued' && !ctx.keepAttempt) task.attempt += 1;
      task.state = to;
      task.updatedAt = now;
      if (ctx.stage) task.stage = ctx.stage;
      if (ctx.executionId) task.lastExecutionId = ctx.executionId;
      if (ctx.reason) task.stateReason = ctx.reason;
      else if (!REASON_REQUIRED.includes(to)) delete task.stateReason;
      if (ctx.error) task.lastError = ctx.error;
      updated = structuredClone(task);
    });
    if (!updated || !from) throw this.illegal(runId, taskId, 'state store did not apply the transition');
    await this.opts.bus.emit({
      runId,
      type: 'task.state_changed',
      taskId,
      ...(ctx.executionId ? { executionId: ctx.executionId } : {}),
      status: 'info',
      ...(ctx.error ? { error: ctx.error } : {}),
      data: { from, to, ...(ctx.reason ? { reason: ctx.reason } : {}), attempt: updated.attempt },
    });
    if (CHECKPOINT_AFTER.includes(to)) {
      const cp = await this.opts.store.writeCheckpoint(runId, 'task_transition');
      if (!cp.ok) this.opts.onCheckpointFailure?.(cp.error);
    }
    return updated;
  }

  private illegal(
    runId: RunId,
    taskId: TaskId,
    msg: string,
    from?: TaskState,
    to?: TaskState,
  ): NightGuardFailure {
    return new NightGuardFailure(
      makeError('ILLEGAL_TRANSITION', msg, 'core/tasks/TaskStateMachine', 'transition', {
        runId,
        ...(taskId.startsWith('t-') ? { taskId } : {}),
        details: { from, to },
      }),
    );
  }
}
