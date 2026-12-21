import type { AgentId, ISODateTime, NightGuardError, RunId, TaskId } from './common.js';
export type EventType = string; // narrowed to the §8 catalogue union by the events owner
export interface ExecutionEvent<T extends EventType = EventType> {
  eventId: string; seq: number; ts: ISODateTime; runId: RunId; type: T;
  taskId?: TaskId; agentId?: AgentId; executionId?: string;
  status?: 'started' | 'succeeded' | 'failed' | 'info';
  durationMs?: number; error?: NightGuardError; data: Record<string, unknown>;
}
export type NewEvent = Omit<ExecutionEvent, 'eventId' | 'seq' | 'ts'>;
