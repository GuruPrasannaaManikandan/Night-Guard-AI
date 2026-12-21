import type { ErrorCode } from './errors.js';

export type ISODateTime = string; // ISO-8601 UTC with 'Z'
export type RunId = string; // ng-YYYYMMDD-HHMMSS-xxxxxx
export type TaskId = string; // t-<16 hex>
export type AgentId = 'scout' | 'planner' | 'repair' | 'verifier' | 'reporter';

export type TaskKind = 'sonar_issue' | 'pr_failure' | 'flaky_test' | 'dependency_update';
export type TaskStage = 'plan' | 'repair' | 'verify' | 'publish' | 'report';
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

export const ALL_TASK_STATES: readonly TaskState[] = [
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
] as const;

export type DataStatus = 'available' | 'unavailable' | 'not_configured' | 'not_attempted';

export type ErrorCategory =
  | 'config'
  | 'auth'
  | 'permission'
  | 'not_found'
  | 'rate_limit'
  | 'network'
  | 'external_service'
  | 'invalid_input'
  | 'timeout'
  | 'interrupted'
  | 'state'
  | 'safety'
  | 'internal';

export interface NightGuardError {
  code: ErrorCode;
  category: ErrorCategory;
  message: string; // human readable, already redacted
  component: string; // e.g. 'integrations/github'
  operation: string; // e.g. 'getRepository'
  retryable: boolean;
  runId?: RunId;
  taskId?: TaskId;
  details?: Record<string, unknown>; // redacted, JSON-serialisable
  cause?: { name: string; message: string };
  occurredAt: ISODateTime;
}

/** Result type used by every public module method that can fail expectedly. */
export type Result<T> = { ok: true; value: T } | { ok: false; error: NightGuardError };

export function ok<T>(value: T): Result<T> {
  return { ok: true, value };
}

export function err<T = never>(error: NightGuardError): Result<T> {
  return { ok: false, error };
}

export function makeError(
  params: Omit<NightGuardError, 'occurredAt'> & { occurredAt?: ISODateTime },
): NightGuardError {
  return {
    ...params,
    occurredAt: params.occurredAt ?? new Date().toISOString(),
  };
}

export function isNightGuardError(value: unknown): value is NightGuardError {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v['code'] === 'string' &&
    typeof v['category'] === 'string' &&
    typeof v['message'] === 'string' &&
    typeof v['component'] === 'string' &&
    typeof v['operation'] === 'string' &&
    typeof v['retryable'] === 'boolean' &&
    typeof v['occurredAt'] === 'string'
  );
}
