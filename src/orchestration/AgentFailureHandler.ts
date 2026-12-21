/**
 * AgentFailureHandler — F46 Agent Failure Handling (doc 01 §4.7).
 * Records `agent.failed`, consults Deeraj's RetryPolicy (F69, consumed through ports — never implemented
 * here) and moves the task to retry_pending (with delay), failed or awaiting_human_review using only
 * legal §9 transitions. Only the failing task is touched; a single task error never marks the agent
 * itself failed (that happens only when the runtime cannot be initialised).
 */
import type { AgentId, NightGuardError, RunId } from '../contracts/common.js';
import type { EventBus } from '../contracts/events.js';
import type { Task, TaskStage, TaskState } from '../contracts/tasks.js';
import type { TaskStateMachine } from '../core/tasks/TaskStateMachine.js';
import type { RetryDecision, RetryPolicy } from './ports.js';

export interface FailureOutcome {
  state: TaskState;
  decision: RetryDecision;
  /** When state is retry_pending: requeue after this delay. */
  retryAfterMs?: number;
}

export class AgentFailureHandler {
  constructor(
    private readonly deps: { runId: RunId; sm: TaskStateMachine; retry: RetryPolicy; bus: EventBus },
  ) {}

  async handle(
    task: Task,
    error: NightGuardError,
    stage: TaskStage,
    agentId: AgentId | null,
    executionId?: string,
  ): Promise<FailureOutcome> {
    const { runId, sm, bus } = this.deps;
    await bus.emit({
      runId,
      type: 'agent.failed',
      taskId: task.taskId,
      ...(agentId ? { agentId } : {}),
      ...(executionId ? { executionId } : {}),
      status: 'failed',
      error,
      data: { agentId: agentId ?? 'none', stage, attempt: task.attempt, code: error.code },
    });
    const decision = this.deps.retry.decide(error, task.attempt, task.maxAttempts);
    // Never retry past the attempt budget, whatever the policy says (F78: counters asserted).
    const exhausted = task.attempt >= task.maxAttempts;
    const next: RetryDecision['nextState'] =
      decision.retry && !exhausted
        ? 'retry_pending'
        : decision.nextState === 'retry_pending'
          ? 'failed'
          : decision.nextState;
    const base = { error, ...(executionId ? { executionId } : {}) };
    const from = task.state;

    if (next === 'retry_pending') {
      await sm.transition(runId, task.taskId, 'retry_pending', {
        ...base,
        reason: decision.reason || error.code,
      });
      await bus.emit({
        runId,
        type: 'retry.scheduled',
        taskId: task.taskId,
        status: 'info',
        data: {
          attempt: task.attempt,
          nextAttempt: task.attempt + 1,
          delayMs: decision.delayMs,
          reason: decision.reason,
        },
      });
      return { state: 'retry_pending', decision, retryAfterMs: decision.delayMs };
    }

    // D4: a retryable failure that ran out of attempts is `retries_exhausted`, whatever the policy's wording.
    const outOfAttempts = exhausted && (decision.retry || error.retryable);
    const reason = outOfAttempts ? 'retries_exhausted' : decision.reason || error.code;
    if (outOfAttempts) {
      await bus.emit({
        runId,
        type: 'retry.exhausted',
        taskId: task.taskId,
        status: 'failed',
        error,
        data: { attempt: task.attempt, maxAttempts: task.maxAttempts },
      });
    }
    if (
      next === 'awaiting_human_review' &&
      (from === 'running' || from === 'queued' || from === 'interrupted')
    ) {
      await sm.transition(runId, task.taskId, 'awaiting_human_review', { ...base, reason });
      return { state: 'awaiting_human_review', decision };
    }
    // `failed` (or human review from a state without that edge): running → failed directly; from
    // verifying / rejected the §9 path is via retry_pending → failed.
    if (from === 'running' || from === 'rejected' || from === 'retry_pending') {
      await sm.transition(runId, task.taskId, 'failed', { ...base, reason });
    } else {
      await sm.transition(runId, task.taskId, 'retry_pending', { ...base, reason });
      await sm.transition(runId, task.taskId, 'failed', { ...base, reason });
    }
    return { state: 'failed', decision };
  }
}
