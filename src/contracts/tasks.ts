import type { ISODateTime, NightGuardError, RunId, TaskId } from './common.js';
import type { Workspace } from './repair.js';
import type { PullRequestRef } from './verification.js';
export type TaskKind = 'sonar_issue' | 'pr_failure' | 'flaky_test' | 'dependency_update';
export type TaskStage = 'plan' | 'repair' | 'verify' | 'publish' | 'report';
export type TaskPriority = 'critical' | 'high' | 'medium' | 'low';
export type TaskState =
  | 'queued' | 'assigned' | 'running' | 'verifying'
  | 'accepted' | 'rejected' | 'failed' | 'interrupted' | 'retry_pending'
  | 'awaiting_human_review' | 'skipped' | 'cancelled';
export const TERMINAL_TASK_STATES: readonly TaskState[] = ['accepted', 'failed', 'skipped', 'cancelled', 'awaiting_human_review'];
export interface TaskDependency { taskId: TaskId; reason: 'same_file' | 'explicit' | 'ordering'; requiredState: 'accepted' | 'terminal'; }
export interface Task {
  taskId: TaskId; runId: RunId; kind: TaskKind; issueId: string; title: string;
  priority: TaskPriority; score: number; state: TaskState; stage: TaskStage;
  attempt: number; maxAttempts: number; dependsOn: TaskDependency[];
  planId?: string; workspace?: Workspace; lastExecutionId?: string; pullRequest?: PullRequestRef;
  stateReason?: string; lastError?: NightGuardError;
  createdAt: ISODateTime; updatedAt: ISODateTime;
}
