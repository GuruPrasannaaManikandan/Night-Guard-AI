/** RepairService interface and the F51 execution record (doc 02 §5, §9). */
import type { Result, RunId, TaskId } from '../contracts/common.js';
import type { RepairPlan } from '../contracts/maintenance.js';
import type { RepairExecution, TirionResult, Workspace } from '../contracts/repair.js';
import type { AnalysisResult, IssueResolutionCheck } from '../contracts/verification.js';
import type { RepairPrompt, TirionInvocation } from '../integrations/tirion/index.js';

export interface RepairService {
  prepare(
    plan: RepairPlan,
    ws: Workspace,
    attempt: number,
  ): Promise<Result<{ prompt: RepairPrompt; invocation: TirionInvocation }>>;
  complete(
    inv: TirionInvocation,
    supervisorResult: { status: string; exitCode: number | null; stderr: string },
  ): Promise<RepairExecution>;
  checkIssueResolved(
    plan: RepairPlan,
    ws: Workspace,
    analysis: AnalysisResult,
    signal?: AbortSignal,
  ): Promise<IssueResolutionCheck>;
}

/** Stored as runs/<runId>/tirion/<executionId>.record.json, at start and at the end. */
export interface TirionExecutionRecord {
  executionId: string;
  taskId: TaskId;
  runId: RunId;
  attempt: number;
  startedAt: string;
  endedAt?: string;
  status: RepairExecution['status'];
  tirion?: TirionResult;
  patchPath?: string;
}
