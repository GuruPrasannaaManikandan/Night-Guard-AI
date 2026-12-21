import type { ErrorCode } from './errors.js';
export type { ErrorCode } from './errors.js';

export type ISODateTime = string;
export type RunId = string;
export type TaskId = string;
export type AgentId = 'scout' | 'planner' | 'repair' | 'verifier' | 'reporter';
export type DataStatus = 'available' | 'unavailable' | 'not_configured' | 'not_attempted';
export type ErrorCategory =
  | 'config' | 'auth' | 'permission' | 'not_found' | 'rate_limit' | 'network'
  | 'external_service' | 'invalid_input' | 'timeout' | 'interrupted'
  | 'state' | 'safety' | 'internal';

export interface NightGuardError {
  code: ErrorCode;
  category: ErrorCategory;
  message: string;
  component: string;
  operation: string;
  retryable: boolean;
  runId?: RunId;
  taskId?: TaskId;
  details?: Record<string, unknown>;
  cause?: { name: string; message: string };
  occurredAt: ISODateTime;
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: NightGuardError };

export const ok = <T>(value: T): Result<T> => ({ ok: true, value });
export const err = <T = never>(error: NightGuardError): Result<T> => ({ ok: false, error });

export function ngError(
  code: ErrorCode, category: ErrorCategory, message: string,
  o: { component: string; operation: string; retryable?: boolean } & Partial<Omit<NightGuardError, 'code' | 'category' | 'message'>>,
): NightGuardError {
  return { retryable: false, occurredAt: new Date().toISOString(), ...o, code, category, message };
}

/** Thrown variant for code paths that cannot return Result (e.g. StateStore.update). */
export class NightGuardException extends Error {
  constructor(public readonly error: NightGuardError) { super(`${error.code}: ${error.message}`); }
}
