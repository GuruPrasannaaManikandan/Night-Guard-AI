/** Tirion adapter interfaces (doc 02 §3.2, §5). */
import type { NightGuardError, Result, RunId, TaskId } from '../../contracts/common.js';
import type { MaintenanceIssue, RepairPlan } from '../../contracts/maintenance.js';
import type { TirionResult, Workspace } from '../../contracts/repair.js';
import type { TaskState } from '../../contracts/tasks.js';

export interface RepairPrompt {
  promptId: string;
  taskId: TaskId;
  templateVersion: 'repair.v1';
  text: string;
  sha256: string;
  path: string;
}
export interface TirionInvocation {
  executionId: string;
  taskId: TaskId;
  runId: RunId;
  attempt: number;
  workspace: Workspace;
  prompt: RepairPrompt;
  timeoutSec: number;
}
export interface TirionAdapter {
  preflight(): Promise<Result<{ version: string; authConfigured: boolean }>>;
  buildArgs(inv: TirionInvocation): { command: string; args: string[]; stdin: string; resultFile: string };
  parseResult(resultFile: string, exitCode: number | null, stderr: string): TirionResult;
  mapExit(r: TirionResult): { error?: NightGuardError; nextState: TaskState };
}

export interface ContextPart {
  path: string;
  startLine: number;
  endLine: number;
  text: string;
}
/** Bounded, redacted input for the prompt. */
export interface RepairContext {
  taskId: TaskId;
  text: string;
  bytes: number;
  redactions: number;
  parts: ContextPart[];
  issue: MaintenanceIssue;
  rule?: { name: string; guidance: string };
}
export interface ContextProvider {
  build(plan: RepairPlan, ws: Workspace): Promise<Result<RepairContext>>;
}
export interface PromptBuilder {
  /** `previous`: why the last attempt was not accepted, so a retry does not repeat it. */
  build(plan: RepairPlan, ctx: RepairContext, attempt: number, previous?: readonly string[]): RepairPrompt;
}
export type RedactorPort = { redact(text: string): string };
export type IssueLookup = (issueId: string) => Promise<MaintenanceIssue | undefined>;
