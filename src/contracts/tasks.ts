import type {
  ISODateTime,
  NightGuardError,
  RunId,
  TaskId,
  TaskKind,
  TaskPriority,
  TaskStage,
  TaskState,
} from './common.js';
import type { Workspace } from './repair.js';
import type { PullRequestRef } from './verification.js';

export { ALL_TASK_STATES, type TaskKind, type TaskPriority, type TaskStage, type TaskState } from './common.js';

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
  planId?: string;
  workspace?: Workspace;
  lastExecutionId?: string;
  pullRequest?: PullRequestRef;
  stateReason?: string; // required for rejected/failed/skipped/awaiting_human_review
  lastError?: NightGuardError;
  createdAt: ISODateTime;
  updatedAt: ISODateTime;
}
