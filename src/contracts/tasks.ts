/**
 * Tasks — INTEGRATION_MATRIX §7.4. Producer: Prasannaa (state machine), Chetan (plans).
 * D1: TaskStage 'discover', Task.discoveryTaskId. D4: StateReason union (recommended, pending confirmation).
 */
import type { DiscoveryTaskId, ISODateTime, NightGuardError, RunId, TaskId, TaskKind } from './common.js';
import type { Workspace } from './workspace.js';
import type { PullRequestRef } from './verification.js';

export type { TaskKind } from './common.js';
export const TASK_KINDS: readonly TaskKind[] = [
  'sonar_issue',
  'pr_failure',
  'flaky_test',
  'dependency_update',
];

export type TaskStage = 'discover' | 'plan' | 'repair' | 'verify' | 'publish' | 'report';
export type TaskPriority = 'critical' | 'high' | 'medium' | 'low';

export type TaskState =
  | 'queued'
  | 'assigned'
  | 'running'
  | 'verifying'
  | 'accepted'
  | 'rejected'
  | 'failed'
  | 'interrupted'
  | 'retry_pending'
  | 'awaiting_human_review'
  | 'skipped'
  | 'cancelled';

export const TASK_STATES: readonly TaskState[] = [
  'queued',
  'assigned',
  'running',
  'verifying',
  'accepted',
  'rejected',
  'failed',
  'interrupted',
  'retry_pending',
  'awaiting_human_review',
  'skipped',
  'cancelled',
];

/** §9: states a task never leaves within a run. `rejected` is not terminal (D5). */
export const TERMINAL_TASK_STATES: readonly TaskState[] = [
  'accepted',
  'failed',
  'skipped',
  'cancelled',
  'awaiting_human_review',
];

/**
 * D4: reasons that tests assert on. Free text is still allowed for human detail via `string & {}`,
 * but code paths set one of the listed reasons.
 */
export type StateReason =
  | 'no_change'
  | 'retries_exhausted'
  | 'DEPENDENCY_FAILED'
  | 'BLOCKED_PERMISSIONS'
  | 'INSUFFICIENT_CONTEXT'
  | 'quality_gate_failed'
  | 'agent_unavailable'
  | 'shutdown'
  | 'limit_exceeded'
  | (string & {});

export interface TaskDependency {
  taskId: TaskId;
  reason: 'same_file' | 'explicit' | 'ordering';
  requiredState: 'accepted' | 'terminal';
}

export interface Task {
  taskId: TaskId;
  runId: RunId; // run that created it
  kind: TaskKind;
  issueId: string;
  title: string;
  priority: TaskPriority;
  score: number;
  state: TaskState;
  stage: TaskStage;
  attempt: number; // starts at 1
  maxAttempts: number;
  dependsOn: TaskDependency[];
  discoveryTaskId?: DiscoveryTaskId; // D1
  planId?: string;
  workspace?: Workspace;
  lastExecutionId?: string;
  pullRequest?: PullRequestRef;
  stateReason?: StateReason; // required for rejected/failed/skipped/awaiting_human_review
  lastError?: NightGuardError;
  createdAt: ISODateTime;
  updatedAt: ISODateTime;
}
