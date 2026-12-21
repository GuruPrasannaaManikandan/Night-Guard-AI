import type { AgentId, ISODateTime, NightGuardError, RunId, TaskId } from './common.js';

export type EventType =
  | 'session.started'
  | 'session.failed_to_start'
  | 'session.scheduled'
  | 'session.shutdown_requested'
  | 'session.stopped'
  | 'session.completed'
  | 'agent.initialised'
  | 'agent.status_changed'
  | 'agent.failed'
  | 'agent.message'
  | 'task.created'
  | 'task.deduplicated'
  | 'task.assigned'
  | 'task.state_changed'
  | 'task.handoff'
  | 'task.handoff_failed'
  | 'task.skipped_on_resume'
  | 'scan.completed'
  | 'sonar.issues_retrieved'
  | 'plan.created'
  | 'workspace.created'
  | 'workspace.reset'
  | 'workspace.removed'
  | 'tirion.started'
  | 'tirion.finished'
  | 'verify.build'
  | 'verify.tests'
  | 'verify.regression'
  | 'verify.analysis'
  | 'verify.quality_gate'
  | 'verify.issue_resolution'
  | 'verify.decision'
  | 'pr.created'
  | 'pr.reused'
  | 'pr.failed'
  | 'pr.opened'
  | 'pr.updated'
  | 'pr.closed'
  | 'checkpoint.written'
  | 'checkpoint.failed'
  | 'recovery.started'
  | 'recovery.interrupted_detected'
  | 'recovery.state_reconciled'
  | 'recovery.completed'
  | 'recovery.failed'
  | 'retry.scheduled'
  | 'retry.exhausted'
  | 'limit.exceeded'
  | 'report.generated';

export interface ExecutionEvent<T extends EventType = EventType> {
  eventId: string;
  seq: number; // seq assigned by StateStore.appendEvent, monotonic per run
  ts: ISODateTime;
  runId: RunId;
  type: T;
  taskId?: TaskId;
  agentId?: AgentId;
  executionId?: string;
  status?: 'started' | 'succeeded' | 'failed' | 'info';
  durationMs?: number;
  error?: NightGuardError;
  data: Record<string, unknown>; // redacted payload; schema per event in §8
}

export interface LogRecord {
  ts: ISODateTime;
  level: 'debug' | 'info' | 'warn' | 'error';
  runId?: RunId;
  taskId?: TaskId;
  agentId?: AgentId;
  component: string;
  event?: EventType;
  operation?: string;
  status?: string;
  durationMs?: number;
  msg: string;
  error?: NightGuardError;
}

export interface EventBus {
  emit(e: Omit<ExecutionEvent, 'eventId' | 'seq' | 'ts'>): Promise<ExecutionEvent>;
  subscribe(fn: (e: ExecutionEvent) => void): () => void;
}
