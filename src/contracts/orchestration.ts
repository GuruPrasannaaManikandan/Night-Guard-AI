import type { AgentId, ISODateTime, NightGuardError, RunId, TaskId } from './common.js';
export type SessionState =
  | 'starting' | 'failed_to_start' | 'running' | 'stopping'
  | 'stopped' | 'interrupted' | 'recovering' | 'completed' | 'failed';
export type WorkflowKind = 'tech_debt' | 'pr_monitoring' | 'flaky_tests' | 'dependencies';
export interface RunOptions {
  unattended: boolean; detach: boolean; maxDurationMinutes: number; maxTasks: number;
  dryRun: boolean; startAt?: ISODateTime; workflows: WorkflowKind[];
}
export interface MaintenanceSession {
  runId: RunId; repositoryId: string; state: SessionState;
  startedAt: ISODateTime; endedAt?: ISODateTime; baseSha: string;
  options: RunOptions; configHash: string;
  host: { hostname: string; pid: number; platform: string; node: string };
  resumedFrom?: { checkpointId: string; at: ISODateTime }[];
}
export interface Workflow {
  workflowId: string; runId: RunId; kind: WorkflowKind;
  state: 'pending' | 'running' | 'completed' | 'failed' | 'skipped';
  taskIds: TaskId[];
}
export type AgentState = 'initialising' | 'idle' | 'running' | 'completed' | 'failed' | 'interrupted' | 'stale';
export interface AgentStatusRecord {
  agentId: AgentId; status: AgentState; currentTaskId?: TaskId; lastError?: NightGuardError; updatedAt: ISODateTime;
}
