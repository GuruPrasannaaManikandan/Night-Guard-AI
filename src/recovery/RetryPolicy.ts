import type { ErrorCode, NightGuardError } from '../contracts/common.js';

export interface RetryDecision { retry: boolean; delayMs: number; reason: string; nextState: 'retry_pending' | 'failed' | 'awaiting_human_review'; }
export interface RetryPolicy { decide(error: NightGuardError, attempt: number, maxAttempts: number): RetryDecision; }

export const HARD_MAX_ATTEMPTS = 5;
export const BACKOFF_MS = [30_000, 120_000, 300_000] as const;

/** F69 — pure. `attempt` is the attempt that just failed (1-based). */
export class DefaultRetryPolicy implements RetryPolicy {
  constructor(private readonly backoff: readonly number[] = BACKOFF_MS) {}

  decide(error: NightGuardError, attempt: number, maxAttempts: number): RetryDecision {
    const max = Math.min(Math.max(1, maxAttempts), HARD_MAX_ATTEMPTS);
    const safety = error.category === 'safety';
    const terminal: RetryDecision['nextState'] = safety ? 'awaiting_human_review' : 'failed';
    if (!error.retryable) return { retry: false, delayMs: 0, reason: `non_retryable:${error.code}`, nextState: terminal };
    if (attempt >= max) return { retry: false, delayMs: 0, reason: 'retries_exhausted', nextState: terminal };
    const delayMs = this.backoff[Math.min(attempt - 1, this.backoff.length - 1)] ?? 0;
    return { retry: true, delayMs, reason: `retryable:${error.code}`, nextState: 'retry_pending' };
  }
}

export const isRetryableCode = (c: ErrorCode) =>
  ['GITHUB_RATE_LIMITED', 'GITHUB_UNAVAILABLE', 'SONAR_RATE_LIMITED', 'SONAR_UNAVAILABLE', 'SONAR_RETRIEVAL_FAILED',
    'TIRION_FAILED', 'TIRION_CONNECTION_LOST', 'TIRION_TIMEOUT', 'TIRION_OUTPUT_MALFORMED', 'TIRION_INTERRUPTED',
    'AGENT_RUN_FAILED', 'HANDOFF_FAILED', 'COMMAND_TIMEOUT', 'SONAR_ANALYSIS_FAILED', 'QUALITY_GATE_UNAVAILABLE',
    'PR_CREATE_FAILED'].includes(c);
