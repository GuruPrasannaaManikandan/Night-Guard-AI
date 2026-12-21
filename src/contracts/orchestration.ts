import type { AgentId, ISODateTime, NightGuardError, RunId, TaskId, TaskState } from './common.js';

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

export type WorkflowKind = 'tech_debt' | 'pr_monitoring' | 'flaky_tests' | 'dependencies';

export interface RunOptions {
  unattended: boolean;
  detach: boolean;
  maxDurationMinutes: number; // default 480, max 720
  maxTasks: number; // default 20
  dryRun: boolean; // plan only, no Tirion
  startAt?: ISODateTime;
  workflows: WorkflowKind[];
}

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

export interface Workflow {
  workflowId: string; // `${runId}:${kind}`
  runId: RunId;
  kind: WorkflowKind;
  state: 'pending' | 'running' | 'completed' | 'failed' | 'skipped';
  taskIds: TaskId[];
}

export type AgentState =
  | 'initialising'
  | 'idle'
  | 'running'
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'stale';

export interface AgentDescriptor {
  agentId: AgentId;
  role: 'Repository Scout' | 'Intelligence and Planning' | 'Repair' | 'Verification' | 'Reporting';
  omegaKind: 'agent' | 'subagent_profile';
  model?: string; // e.g. 'openai:gpt-…' from OMEGA_MODEL
  tools: string[];
}

export interface AgentStatusRecord {
  agentId: AgentId;
  status: AgentState;
  currentTaskId?: TaskId;
  lastError?: NightGuardError;
  updatedAt: ISODateTime;
}

export interface AgentMessage<P = unknown> {
  messageId: string; // ULID
  runId: RunId;
  taskId: TaskId;
  correlationId: string; // = executionId
  from: AgentId;
  to: AgentId;
  type: 'stage_output' | 'stage_failed' | 'needs_human' | 'uncertain' | 'ack';
  payload: P;
  sentAt: ISODateTime;
}

export interface RunProgress {
  runId: RunId;
  state: SessionState;
  startedAt: ISODateTime;
  endedAt?: ISODateTime;
  activeTaskIds: TaskId[];
  counts: Record<TaskState, number>;
  totalTasks: number;
  agents: AgentStatusRecord[];
  heartbeatAt?: ISODateTime;
  heartbeatAgeMs?: number;
  stale: boolean;
  lastError?: NightGuardError;
}
