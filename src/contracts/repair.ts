/**
 * Repair execution — INTEGRATION_MATRIX §7.6. Producer: Chetan (transcribed, not implemented here).
 * `Workspace` is re-exported from workspace.ts (D14) so existing imports keep working.
 */
import type { ISODateTime, NightGuardError, RunId, TaskId } from './common.js';
export type { Workspace } from './workspace.js';

export interface ChangeSet {
  files: { path: string; status: 'M' | 'A' | 'D' | 'R' }[];
  diffStat: string;
  patchPath: string;
}
export interface TirionResult {
  exitCode: number | null;
  exitClassification?:
    | 'success'
    | 'incomplete'
    | 'failure'
    | 'permission_fail'
    | 'structured_output_invalid'
    | 'budget_cap'
    | 'connection_lost'
    | 'cancelled';
  outcomeStatus?: 'completed' | 'incomplete' | 'failed' | 'cancelled';
  sessionId?: string;
  finalText?: string;
  usage?: Record<string, unknown>;
  outputStatus: 'available' | 'unavailable' | 'malformed';
  stderrTailPath?: string;
  resultFilePath?: string;
}
export type RepairExecutionStatus =
  'running' | 'succeeded' | 'no_change' | 'failed' | 'timed_out' | 'cancelled' | 'interrupted';
export interface RepairExecution {
  executionId: string;
  taskId: TaskId;
  runId: RunId;
  attempt: number;
  omegaSessionId?: string;
  promptId: string;
  status: RepairExecutionStatus;
  changeSet?: ChangeSet;
  tirion?: TirionResult;
  error?: NightGuardError;
  startedAt: ISODateTime;
  endedAt?: ISODateTime;
  durationMs?: number;
}
