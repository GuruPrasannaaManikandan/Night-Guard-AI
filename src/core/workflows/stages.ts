/**
 * Stage executor contract (doc 01 §4.2). Stage executors are thin: they call Omega through the runtime
 * handle and other owners' services through ports, and return a Result. Registry (§4.2):
 *   discover→scout(+planner via Omega handoff), repair→repair subagent, verify→verifier,
 *   publish→PrService (no agent), report→reporter.
 */
import type { AgentId, Result, RunId, WorkItemId } from '../../contracts/common.js';
import type { EventBus } from '../../contracts/events.js';
import type { TaskStage } from '../../contracts/tasks.js';

export interface StageContext {
  runId: RunId;
  workItemId: WorkItemId; // TaskId, or DiscoveryTaskId for the discover stage (D1)
  attempt: number;
  executionId: string;
  signal: AbortSignal;
  emit: EventBus['emit'];
  /** Called with Omega's run id when an agent stage's Omega run returns (F40 TaskAssignment.omegaRunId). */
  onOmegaRun?: (omegaRunId: string) => void;
}

export interface StageExecutor<I, O> {
  readonly stage: TaskStage;
  readonly agentId: AgentId | null; // null: publish has no agent
  run(input: I, ctx: StageContext): Promise<Result<O>>;
}

export const STAGE_AGENT: Record<TaskStage, AgentId | null> = {
  discover: 'scout',
  plan: 'planner',
  repair: 'repair',
  verify: 'verifier',
  publish: null,
  report: 'reporter',
};

/** Combines the shutdown signal with a per-call limit (F78: omega.maxRunDurationMs). */
export function boundedSignal(parent: AbortSignal, timeoutMs: number): AbortSignal {
  return AbortSignal.any([parent, AbortSignal.timeout(timeoutMs)]);
}
