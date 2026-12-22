/**
 * Session, workflow, agents — INTEGRATION_MATRIX §7.3. Producer: Prasannaa.
 * D1: AgentMessage.taskId is a WorkItemId; DiscoveryCycle. D12: ExecutionLimits, RunProgress.
 * (Recommended options from the contract review package, pending four-way confirmation.)
 */
import type {
  AgentId,
  DiscoveryTaskId,
  ISODateTime,
  NightGuardError,
  RunId,
  TaskId,
  WorkItemId,
} from './common.js';
import type { TaskState } from './tasks.js';

export type SessionState =
  | 'starting'
  | 'failed_to_start'
  | 'running'
  | 'stopping'
  | 'stopped'
  | 'interrupted'
  | 'recovering'
  | 'completed'
  | 'failed';

export interface MaintenanceSession {
  runId: RunId;
  repositoryId: string;
  state: SessionState;
  startedAt: ISODateTime;
  endedAt?: ISODateTime;
  baseSha: string; // default-branch SHA at start
  options: RunOptions;
  configHash: string; // sha256 of effective non-secret config
  host: { hostname: string; pid: number; platform: string; node: string };
  resumedFrom?: { checkpointId: string; at: ISODateTime }[];
}

export interface RunOptions {
  unattended: boolean;
  detach: boolean;
  maxDurationMinutes: number; // default 480, max 720
  maxTasks: number; // default 20
  dryRun: boolean; // plan only, no Tirion
  startAt?: ISODateTime;
  workflows: WorkflowKind[];
}
export type WorkflowKind = 'tech_debt' | 'pr_monitoring' | 'flaky_tests' | 'dependencies';

export interface Workflow {
  workflowId: string; // `${runId}:${kind}`
  runId: RunId;
  kind: WorkflowKind;
  state: 'pending' | 'running' | 'completed' | 'failed' | 'skipped';
  taskIds: TaskId[];
  error?: NightGuardError; // why it is `failed` (C28)
}

export type AgentState =
  'initialising' | 'idle' | 'running' | 'completed' | 'failed' | 'interrupted' | 'stale';
export type AgentRole =
  'Repository Scout' | 'Intelligence and Planning' | 'Repair' | 'Verification' | 'Reporting';

export interface AgentDescriptor {
  agentId: AgentId;
  role: AgentRole;
  omegaKind: 'agent' | 'subagent_profile';
  model?: string;
  tools: string[];
}

/** D11: no `role` (read it from AgentDescriptor); `stale` is computed on read, never persisted. */
export interface AgentStatusRecord {
  agentId: AgentId;
  status: AgentState;
  currentTaskId?: WorkItemId;
  lastError?: NightGuardError;
  updatedAt: ISODateTime;
}

export type AgentMessageType = 'stage_output' | 'stage_failed' | 'needs_human' | 'uncertain' | 'ack';
export interface AgentMessage<P = unknown> {
  messageId: string; // ULID
  runId: RunId;
  taskId: WorkItemId; // D1
  correlationId: string; // = executionId
  from: AgentId;
  to: AgentId;
  type: AgentMessageType;
  payload: P;
  sentAt: ISODateTime;
}

/** D1: one scout + planner cycle; lives in RunState.discoveries, never in RunState.tasks. */
export interface DiscoveryCycle {
  discoveryTaskId: DiscoveryTaskId;
  runId: RunId;
  cycle: number; // starts at 1
  state: 'running' | 'completed' | 'failed' | 'interrupted';
  startedAt: ISODateTime;
  endedAt?: ISODateTime;
  createdTaskIds: TaskId[];
  linkedTaskIds: TaskId[];
  error?: NightGuardError;
}

/** D12: effective limits (config `limits` + tirion/omega timeouts), F43/F78 input. */
export interface ExecutionLimits {
  maxConcurrentTasks: number; // default 1, max 3
  maxTasksPerRun: number; // default 20, max 100
  maxAttempts: number; // default 2, max 5
  maxDurationMinutes: number; // default 480, max 720
  rediscoverEveryMinutes: number; // default 60
  stopWhenIdle: boolean;
  tirionTimeoutSec: number; // default 900, max 3600
  commandTimeoutSec: number; // default 600
  verificationTimeoutSec: number; // one whole verification; derived from its steps' limits (C25)
  omegaMaxRunDurationMs: number; // default 600000
  maxHandoffs: number; // default 1
}

/** D12: F76 status snapshot, rendered by Agneay's `nightguard status`. */
export interface RunProgress {
  runId: RunId;
  state: SessionState;
  activeTaskIds: TaskId[];
  counts: Record<TaskState, number>;
  agents: AgentStatusRecord[];
  heartbeatAt?: ISODateTime;
  stale: boolean;
}
