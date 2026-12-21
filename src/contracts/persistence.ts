import type { AgentId, ISODateTime, Result, RunId, TaskId } from './common.js';
import type { ExecutionEvent, NewEvent } from './events.js';
import type { MaintenanceIssue, RepairPlan } from './maintenance.js';
import type { AgentStatusRecord, MaintenanceSession, SessionState, Workflow } from './orchestration.js';
import type { Task, TaskStage } from './tasks.js';
import type { VerificationResult } from './verification.js';

export const STATE_SCHEMA_VERSION = 1;
export interface RunState {
  schemaVersion: number; session: MaintenanceSession; workflows: Workflow[];
  tasks: Record<TaskId, Task>; agents: Partial<Record<AgentId, AgentStatusRecord>>;
  plans: Record<string, RepairPlan>; issues: Record<string, MaintenanceIssue>;
  /** Persisted verification results keyed by executionId (needed by PrService guard and recovery). */
  verifications?: Record<string, VerificationResult>;
  recoveries?: RecoveryRecord[];
  lastCheckpointSeq: number; updatedAt: ISODateTime;
}
export interface Checkpoint {
  checkpointId: string; runId: RunId; seq: number; schemaVersion: number;
  reason: 'run_started' | 'planning_completed' | 'task_transition' | 'shutdown' | 'recovery_completed' | 'periodic';
  createdAt: ISODateTime; completedTaskIds: TaskId[]; pendingTaskIds: TaskId[];
  stateSha256: string;
  lastEventSeq: number;
  omegaRefs: { durableRunIds: string[]; subagentSessionIds: string[] };
}
export interface AttemptRecord {
  runId: RunId; taskId: TaskId; issueId: string; attempt: number; stage: TaskStage;
  executionId: string; status: string; startedAt: ISODateTime; endedAt?: ISODateTime;
  changedFiles?: string[]; verification?: Pick<VerificationResult, 'decision' | 'reasons'>; error?: unknown;
}
export interface RecoveryRecord {
  runId: RunId; recoveredAt: ISODateTime; fromCheckpointSeq: number;
  completed: TaskId[];
  toResume: { taskId: TaskId; action: 'restart_stage' | 'rerun_verification' | 'reconcile_pr' }[];
  needsHuman: { taskId: TaskId; reason: string }[];
  outcome: 'recovered' | 'partially_recovered' | 'failed';
}
export interface StateStore {
  createRun(session: MaintenanceSession): Promise<RunState>;
  load(runId: RunId): Promise<Result<RunState>>;
  update(runId: RunId, mutate: (s: RunState) => void): Promise<RunState>;
  appendEvent(e: NewEvent): Promise<ExecutionEvent>;
  appendHistory(r: AttemptRecord): Promise<void>;
  writeCheckpoint(runId: RunId, reason: Checkpoint['reason']): Promise<Result<Checkpoint>>;
  latestCheckpoint(runId: RunId): Promise<Checkpoint | null>;
  listRuns(): Promise<{ runId: RunId; state: SessionState; startedAt: ISODateTime }[]>;
  listHistory(q: { runId: RunId; taskId?: TaskId }): Promise<AttemptRecord[]>;
  readEvents(runId: RunId, opts?: { afterSeq?: number }): AsyncIterable<ExecutionEvent>;
  flush(): Promise<void>;
}
