/**
 * Helpers for the shared error model (INTEGRATION_MATRIX §7.1, §10).
 * Category and retryability always come from the catalogue, so a code can never be mis-classified.
 */
import { ERROR_CATALOGUE } from '../contracts/errors.js';
import type { ErrorCode } from '../contracts/errors.js';
import type { NightGuardError, Result, RunId, TaskId } from '../contracts/common.js';

export interface ErrorExtras {
  runId?: RunId;
  taskId?: TaskId;
  details?: Record<string, unknown>;
  cause?: unknown;
  retryable?: boolean; // override only where §10 says "yes / no" depends on context
}

export function makeError(
  code: ErrorCode,
  message: string,
  component: string,
  operation: string,
  extras: ErrorExtras = {},
): NightGuardError {
  const spec = ERROR_CATALOGUE[code];
  const err: NightGuardError = {
    code,
    category: spec.category,
    message,
    component,
    operation,
    retryable: extras.retryable ?? spec.retryable,
    occurredAt: new Date().toISOString(),
  };
  if (extras.runId) err.runId = extras.runId;
  if (extras.taskId) err.taskId = extras.taskId;
  if (extras.details) err.details = extras.details;
  if (extras.cause !== undefined) err.cause = causeOf(extras.cause);
  return err;
}

function causeOf(cause: unknown): { name: string; message: string } {
  if (cause instanceof Error) return { name: cause.name, message: cause.message };
  return { name: 'NonError', message: String(cause) };
}

/** Throwable carrier for a NightGuardError (used where an interface is documented to throw). */
export class NightGuardFailure extends Error {
  readonly error: NightGuardError;
  constructor(error: NightGuardError) {
    super(`${error.code}: ${error.message}`);
    this.name = 'NightGuardFailure';
    this.error = error;
  }
}

export function isNightGuardError(v: unknown): v is NightGuardError {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as NightGuardError).code === 'string' &&
    (v as NightGuardError).code in ERROR_CATALOGUE &&
    typeof (v as NightGuardError).message === 'string'
  );
}

/** Normalise anything caught into a NightGuardError; unknown errors become `fallback`. */
export function toNightGuardError(
  caught: unknown,
  fallback: ErrorCode,
  component: string,
  operation: string,
  extras: ErrorExtras = {},
): NightGuardError {
  if (caught instanceof NightGuardFailure) return caught.error;
  if (isNightGuardError(caught)) return caught;
  const message = caught instanceof Error ? caught.message : String(caught);
  return makeError(fallback, message, component, operation, { ...extras, cause: caught });
}

export const ok = <T>(value: T): Result<T> => ({ ok: true, value });
export const fail = <T = never>(error: NightGuardError): Result<T> => ({ ok: false, error });
