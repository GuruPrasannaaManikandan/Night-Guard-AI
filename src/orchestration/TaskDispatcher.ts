/**
 * TaskDispatcher — F40 Task Distribution (doc 01 §4.3).
 * Maps task.kind + stage to the role agent via the capability table, checks the agent is available
 * (AgentStatusTracker: failed / stale / unregistered ⇒ AGENT_UNAVAILABLE, state unchanged) and emits
 * `task.assigned`.
 *   - Entry stage (task `queued`): transitions queued → assigned.
 *   - Verify stage (task `running`, repair done): no transition here; the engine then moves the task
 *     running → verifying (§9 has no running → assigned edge).
 * The Omega submission happens in the stage executor (app.run for LLM stages, SubagentSupervisor.start for
 * Tirion). Omega 1.9.0 assigns the run id itself (RunInput has no id), so `omegaRunId` is bound with
 * bindOmegaRun() once the stage's Omega run returns.
 */
import type { AgentId, Result, RunId, TaskId } from '../contracts/common.js';
import type { EventBus } from '../contracts/events.js';
import type { AgentRole } from '../contracts/orchestration.js';
import type { Task, TaskKind, TaskStage } from '../contracts/tasks.js';
import { executionIdOf } from '../contracts/ids.js';
import { roleOf } from '../agents/definitions.js';
import { fail, makeError, ok } from '../core/errors.js';
import type { TaskStateMachine } from '../core/tasks/TaskStateMachine.js';
import type { AgentStatusTracker } from './AgentStatusTracker.js';

export interface TaskAssignment {
  taskId: TaskId;
  agentId: AgentId;
  role: AgentRole;
  stage: TaskStage;
  executionId: string;
  omegaRunId?: string;
  assignedAt: string;
}

type StageMap = Partial<Record<TaskStage, AgentId>>;
const STANDARD: StageMap = { plan: 'planner', repair: 'repair', verify: 'verifier', report: 'reporter' };

export const CAPABILITIES: Record<TaskKind, StageMap> = {
  sonar_issue: STANDARD,
  pr_failure: STANDARD,
  flaky_test: STANDARD,
  dependency_update: STANDARD,
};

export class TaskDispatcher {
  constructor(
    private readonly deps: {
      runId: RunId;
      sm: TaskStateMachine;
      tracker: AgentStatusTracker;
      bus: EventBus;
      now?: () => Date;
    },
  ) {}

  agentFor(kind: TaskKind, stage: TaskStage): AgentId | undefined {
    return CAPABILITIES[kind]?.[stage];
  }

  async dispatch(task: Task, stage: TaskStage = 'repair'): Promise<Result<TaskAssignment>> {
    // verify follows a finished repair (task `running`); every other stage is an entry stage (`queued`).
    const entry = stage !== 'verify';
    if (entry ? task.state !== 'queued' : task.state !== 'running') {
      return fail(
        makeError(
          'ILLEGAL_STATE',
          `cannot dispatch ${stage} for task in state ${task.state}`,
          'orchestration/TaskDispatcher',
          'dispatch',
          { runId: this.deps.runId, taskId: task.taskId, details: { stage, state: task.state } },
        ),
      );
    }
    const agentId = this.agentFor(task.kind, stage);
    if (!agentId || !this.deps.tracker.isAvailable(agentId)) {
      const status = agentId ? (this.deps.tracker.get(agentId)?.status ?? 'unregistered') : 'no capability';
      return fail(
        makeError(
          'AGENT_UNAVAILABLE',
          `no available agent for ${task.kind}/${stage} (${agentId ?? '-'}: ${status})`,
          'orchestration/TaskDispatcher',
          'dispatch',
          {
            runId: this.deps.runId,
            taskId: task.taskId,
            details: { agentId, status, stage },
          },
        ),
      );
    }
    const executionId = executionIdOf(task.taskId, task.attempt, stage);
    if (entry)
      await this.deps.sm.transition(this.deps.runId, task.taskId, 'assigned', { stage, executionId });
    const assignment: TaskAssignment = {
      taskId: task.taskId,
      agentId,
      role: roleOf(agentId),
      stage,
      executionId,
      assignedAt: (this.deps.now ?? (() => new Date()))().toISOString(),
    };
    await this.deps.bus.emit({
      runId: this.deps.runId,
      type: 'task.assigned',
      taskId: task.taskId,
      agentId,
      executionId,
      status: 'info',
      data: { agentId, role: assignment.role, stage, attempt: task.attempt },
    });
    return ok(assignment);
  }

  /** Records the Omega run that served this assignment (known only when the Omega run returns). */
  bindOmegaRun(assignment: TaskAssignment, omegaRunId: string): TaskAssignment {
    if (!omegaRunId) return assignment;
    return { ...assignment, omegaRunId };
  }

  /** assigned → queued (e.g. the agent became unavailable before the stage started). */
  async release(taskId: TaskId, reason: string): Promise<void> {
    await this.deps.sm.transition(this.deps.runId, taskId, 'queued', { reason, keepAttempt: true });
  }
}
