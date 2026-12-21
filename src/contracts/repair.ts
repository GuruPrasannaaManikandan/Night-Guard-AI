import type { ISODateTime, NightGuardError, RunId, TaskId } from './common.js';

export interface Workspace {
  path: string;
  branch: string;
  baseSha: string;
  createdAt: ISODateTime;
}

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
  | 'running'
  | 'succeeded'
  | 'no_change'
  | 'failed'
  | 'timed_out'
  | 'cancelled'
  | 'interrupted';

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
