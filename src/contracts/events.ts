/**
 * Events and logs — INTEGRATION_MATRIX §7.9 and the §8 catalogue. Producer: all; sink: Agneay.
 * D2 (recommended, pending confirmation): EventType is declared here as the §8 names plus
 * task.started, task.finished, recovery.state_reconciled, agent.message_rejected,
 * discovery.started, discovery.completed. D1: taskId may be a DiscoveryTaskId.
 * C26: pr.opened / pr.updated / pr.closed, changes to other people's pull requests seen by PrMonitor (F16).
 */
import type { AgentId, ISODateTime, NightGuardError, RunId, WorkItemId } from './common.js';

export const EVENT_TYPES = [
  // §8 catalogue
  'session.started',
  'session.failed_to_start',
  'session.scheduled',
  'session.shutdown_requested',
  'session.stopped',
  'session.completed',
  'agent.initialised',
  'agent.status_changed',
  'agent.failed',
  'agent.message',
  'task.created',
  'task.deduplicated',
  'task.assigned',
  'task.state_changed',
  'task.handoff',
  'task.handoff_failed',
  'scan.completed',
  'sonar.issues_retrieved',
  'plan.created',
  'workspace.created',
  'workspace.reset',
  'workspace.removed',
  'tirion.started',
  'tirion.finished',
  'verify.build',
  'verify.tests',
  'verify.regression',
  'verify.analysis',
  'verify.quality_gate',
  'verify.issue_resolution',
  'verify.decision',
  'pr.created',
  'pr.reused',
  'pr.failed',
  'checkpoint.written',
  'checkpoint.failed',
  'recovery.started',
  'recovery.interrupted_detected',
  'task.skipped_on_resume',
  'recovery.completed',
  'recovery.failed',
  'retry.scheduled',
  'retry.exhausted',
  'limit.exceeded',
  'report.generated',
  // D2 additions
  'task.started',
  'task.finished',
  'recovery.state_reconciled',
  'agent.message_rejected',
  'discovery.started',
  'discovery.completed',
  // C26 additions
  'pr.opened',
  'pr.updated',
  'pr.closed',
] as const;

export type EventType = (typeof EVENT_TYPES)[number];

export type EventStatus = 'started' | 'succeeded' | 'failed' | 'info';

export interface ExecutionEvent<T extends EventType = EventType> {
  eventId: string; // ULID
  seq: number; // assigned by StateStore.appendEvent, monotonic per run
  ts: ISODateTime;
  runId: RunId;
  type: T;
  taskId?: WorkItemId;
  agentId?: AgentId;
  executionId?: string;
  status?: EventStatus;
  durationMs?: number;
  error?: NightGuardError;
  data: Record<string, unknown>;
}

/** What a producer hands to EventBus.emit; eventId, seq and ts are assigned by the bus and the store. */
export type EventInput<T extends EventType = EventType> = Omit<ExecutionEvent<T>, 'eventId' | 'seq' | 'ts'>;

export interface LogRecord {
  ts: ISODateTime;
  level: 'debug' | 'info' | 'warn' | 'error';
  runId?: RunId;
  taskId?: WorkItemId;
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
  emit(e: EventInput): Promise<ExecutionEvent>;
  subscribe(fn: (e: ExecutionEvent) => void): () => void;
}
