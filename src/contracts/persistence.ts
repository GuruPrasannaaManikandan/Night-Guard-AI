/**
 * Persistence and recovery — INTEGRATION_MATRIX §7.8. Producer: Deeraj (interface only; the concrete
 * FileStateStore is Deeraj's and is NOT implemented in this repository by Prasannaa).
 * D1: RunState.discoveries. D15: StateStore.writeArtifact (recommended, pending Deeraj's confirmation).
 */
import type {
  AgentId,
  DiscoveryTaskId,
  ISODateTime,
  NightGuardError,
  Result,
  RunId,
  TaskId,
} from './common.js';
import type { ExecutionEvent } from './events.js';
import type { MaintenanceIssue, RepairPlan } from './maintenance.js';
import type {
  AgentStatusRecord,
  DiscoveryCycle,
  MaintenanceSession,
  SessionState,
  Workflow,
} from './orchestration.js';
import type { Task, TaskStage } from './tasks.js';
import type { VerificationResult } from './verification.js';

export const STATE_SCHEMA_VERSION = 1;

export interface RunState {
  schemaVersion: number;
  session: MaintenanceSession;
  workflows: Workflow[];
  tasks: Record<TaskId, Task>;
  agents: Record<AgentId, AgentStatusRecord>;
  plans: Record<string, RepairPlan>;
  issues: Record<string, MaintenanceIssue>;
  discoveries: Record<DiscoveryTaskId, DiscoveryCycle>; // D1
  lastCheckpointSeq: number;
  updatedAt: ISODateTime;
}

export type CheckpointReason =
  'run_started' | 'planning_completed' | 'task_transition' | 'shutdown' | 'recovery_completed' | 'periodic';

export interface Checkpoint {
  checkpointId: string;
  runId: RunId;
  seq: number;
  schemaVersion: number;
  reason: CheckpointReason;
  createdAt: ISODateTime;
  completedTaskIds: TaskId[];
  pendingTaskIds: TaskId[];
  stateSha256: string;
  omegaRefs: { durableRunIds: string[]; subagentSessionIds: string[] };
}

export interface AttemptRecord {
  runId: RunId;
  taskId: TaskId;
  issueId: string;
  attempt: number;
  stage: TaskStage;
  executionId: string;
  status: string;
  startedAt: ISODateTime;
  endedAt?: ISODateTime;
  changedFiles?: string[];
  verification?: Pick<VerificationResult, 'decision' | 'reasons'>;
  error?: NightGuardError;
}

export interface RecoveryRecord {
  runId: RunId;
  recoveredAt: ISODateTime;
  fromCheckpointSeq: number;
  completed: TaskId[];
  toResume: { taskId: TaskId; action: 'restart_stage' | 'rerun_verification' | 'reconcile_pr' }[];
  needsHuman: { taskId: TaskId; reason: string }[];
  outcome: 'recovered' | 'partially_recovered' | 'failed';
}

export interface StateStore {
  createRun(session: MaintenanceSession): Promise<RunState>;
  load(runId: RunId): Promise<Result<RunState>>;
  update(runId: RunId, mutate: (s: RunState) => void): Promise<RunState>; // atomic, serialised per run
  /**
   * D9: assigns `seq` (monotonic per run) and returns the stored event. §7.8 declares Promise<void>; the
   * return value is the only way EventBus.emit (§7.9) can hand back the seq, so this is flagged for Deeraj.
   * The input's `seq` is ignored.
   */
  appendEvent(e: ExecutionEvent): Promise<ExecutionEvent>;
  appendHistory(r: AttemptRecord): Promise<void>;
  writeCheckpoint(runId: RunId, reason: CheckpointReason): Promise<Result<Checkpoint>>;
  latestCheckpoint(runId: RunId): Promise<Checkpoint | null>;
  listRuns(): Promise<{ runId: RunId; state: SessionState; startedAt: ISODateTime }[]>;
  listHistory(q: { runId: RunId; taskId?: TaskId }): Promise<AttemptRecord[]>;
  readEvents(runId: RunId, opts?: { afterSeq?: number }): AsyncIterable<ExecutionEvent>;
  /** D15: atomic write of a run artifact (e.g. stage-outputs/<executionId>.json); returns the stored path. */
  writeArtifact(runId: RunId, relPath: string, data: unknown): Promise<Result<string>>;
  flush(): Promise<void>;
}
