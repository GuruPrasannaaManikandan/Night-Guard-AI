/**
 * Scheduler — F73 Scheduled Execution (P1, doc 01 §4.8): `--start-at <ISO8601>` only.
 * Invalid or past times ⇒ CONFIG_INVALID. Waiting sleeps in chunks of at most 60 s and is abortable.
 * `--cron` is deferred (P2) and reported as not implemented (exit code 2), never faked.
 */
import type { NightGuardError, Result, RunId } from '../contracts/common.js';
import type { EventBus } from '../contracts/events.js';
import { fail, makeError, ok } from '../core/errors.js';

const C = 'runtime/Scheduler';
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;
const MAX_CHUNK_MS = 60_000;

export function parseStartAt(value: string, now: Date = new Date()): Result<Date> {
  if (!ISO_WITH_ZONE.test(value)) {
    return fail(
      makeError(
        'CONFIG_INVALID',
        `--start-at must be ISO-8601 with a time zone, got "${value}"`,
        C,
        'parseStartAt',
      ),
    );
  }
  const at = new Date(value);
  if (Number.isNaN(at.getTime()))
    return fail(makeError('CONFIG_INVALID', `--start-at "${value}" is not a valid time`, C, 'parseStartAt'));
  if (at.getTime() <= now.getTime()) {
    return fail(
      makeError('CONFIG_INVALID', `--start-at ${at.toISOString()} is in the past`, C, 'parseStartAt'),
    );
  }
  return ok(at);
}

export const CRON_NOT_IMPLEMENTED = {
  exitCode: 2,
  message: 'scheduled cron execution is not implemented (P2)',
} as const;

export function cronNotImplemented(): NightGuardError {
  return makeError('NOT_IMPLEMENTED', CRON_NOT_IMPLEMENTED.message, C, 'cron');
}

export class Scheduler {
  constructor(private readonly deps: { bus: EventBus; now?: () => number }) {}

  /** Emits `session.scheduled`, then resolves at `at` (or rejects if `signal` aborts first). */
  async waitUntil(runId: RunId, at: Date, signal?: AbortSignal): Promise<void> {
    await this.deps.bus.emit({
      runId,
      type: 'session.scheduled',
      status: 'info',
      data: { startAt: at.toISOString() },
    });
    const now = this.deps.now ?? Date.now;
    for (;;) {
      const left = at.getTime() - now();
      if (left <= 0) return;
      await chunk(Math.min(left, MAX_CHUNK_MS), signal);
    }
  }
}

function chunk(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal?.reason ?? new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
