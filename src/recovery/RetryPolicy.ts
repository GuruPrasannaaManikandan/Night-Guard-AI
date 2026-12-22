/** F69 — pure retry decisions (doc 03 §4). `attempt` is the attempt that just failed (1-based). */
import type { NightGuardError } from '../contracts/common.js';

export interface RetryDecision {
  retry: boolean;
  delayMs: number;
  reason: string;
  nextState: 'retry_pending' | 'failed' | 'awaiting_human_review';
}
export interface RetryPolicy {
  decide(error: NightGuardError, attempt: number, maxAttempts: number): RetryDecision;
}

export const HARD_MAX_ATTEMPTS = 5;
export const BACKOFF_MS: readonly number[] = [30_000, 120_000, 300_000];

export class DefaultRetryPolicy implements RetryPolicy {
  constructor(private readonly backoff: readonly number[] = BACKOFF_MS) {}

  decide(error: NightGuardError, attempt: number, maxAttempts: number): RetryDecision {
    const max = Math.min(Math.max(1, maxAttempts), HARD_MAX_ATTEMPTS);
    const terminal: RetryDecision['nextState'] =
      error.category === 'safety' ? 'awaiting_human_review' : 'failed';
    if (!error.retryable)
      return { retry: false, delayMs: 0, reason: `non_retryable:${error.code}`, nextState: terminal };
    // D4: a retryable error that ran out of attempts is `retries_exhausted`.
    if (attempt >= max) return { retry: false, delayMs: 0, reason: 'retries_exhausted', nextState: terminal };
    const delayMs = this.backoff[Math.min(attempt - 1, this.backoff.length - 1)] ?? 0;
    return { retry: true, delayMs, reason: `retryable:${error.code}`, nextState: 'retry_pending' };
  }
}
