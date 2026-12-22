/**
 * F78 Resource and Timeout Management: effective ExecutionLimits (D12) from config + run options, with
 * §11.1 hard caps re-asserted here (Agneay's config schema enforces them too; orchestration never trusts
 * a caller to have done so).
 */
import type { NightGuardConfig } from '../contracts/config.js';
import { HARD_CAPS } from '../contracts/config.js';
import type { ExecutionLimits, RunOptions } from '../contracts/orchestration.js';

const SCANNER_TIMEOUT_SEC = 900; // SonarAnalysis default (doc 03 §2.3)

/**
 * The longest one verification can take when every step uses its own limit: install, build and tests, install
 * and tests again for the baseline, the scan with its pull-request fallback and the quality gate poll, and the
 * second scan of F14 with its own poll.
 * It only stops a verification that hangs; each step is stopped by its own limit first.
 */
function verificationTimeout(commandSec: number, qualityGateSec: number): number {
  return 5 * commandSec + 3 * SCANNER_TIMEOUT_SEC + 2 * qualityGateSec;
}

export const DEFAULT_LIMITS: ExecutionLimits = {
  maxConcurrentTasks: 1,
  maxTasksPerRun: 20,
  maxAttempts: 2,
  maxDurationMinutes: 480,
  rediscoverEveryMinutes: 60,
  stopWhenIdle: true,
  tirionTimeoutSec: 900,
  commandTimeoutSec: 600,
  verificationTimeoutSec: verificationTimeout(600, 900),
  omegaMaxRunDurationMs: 600_000,
  maxHandoffs: 1,
};

const clamp = (v: number | undefined, min: number, max: number, dflt: number): number => {
  if (v === undefined || !Number.isFinite(v)) return dflt;
  return Math.min(max, Math.max(min, Math.floor(v)));
};

export function resolveLimits(
  cfg?: Partial<Pick<NightGuardConfig, 'limits' | 'tirion' | 'verification' | 'omega'>>,
  options?: Partial<Pick<RunOptions, 'maxDurationMinutes' | 'maxTasks'>>,
): ExecutionLimits {
  const l = cfg?.limits;
  const d = DEFAULT_LIMITS;
  const commandTimeoutSec = clamp(cfg?.verification?.commandTimeoutSec, 10, 3600, d.commandTimeoutSec);
  return {
    maxConcurrentTasks: clamp(l?.maxConcurrentTasks, 1, HARD_CAPS.maxConcurrentTasks, d.maxConcurrentTasks),
    maxTasksPerRun: clamp(
      options?.maxTasks ?? l?.maxTasksPerRun,
      1,
      HARD_CAPS.maxTasksPerRun,
      d.maxTasksPerRun,
    ),
    maxAttempts: clamp(l?.maxAttempts, 1, HARD_CAPS.maxAttempts, d.maxAttempts),
    maxDurationMinutes: clamp(
      options?.maxDurationMinutes ?? l?.maxDurationMinutes,
      1,
      HARD_CAPS.maxDurationMinutes,
      d.maxDurationMinutes,
    ),
    rediscoverEveryMinutes: clamp(
      l?.rediscoverEveryMinutes,
      1,
      HARD_CAPS.maxDurationMinutes,
      d.rediscoverEveryMinutes,
    ),
    stopWhenIdle: l?.stopWhenIdle ?? d.stopWhenIdle,
    tirionTimeoutSec: clamp(cfg?.tirion?.timeoutSec, 30, HARD_CAPS.tirionTimeoutSec, d.tirionTimeoutSec),
    commandTimeoutSec,
    verificationTimeoutSec: verificationTimeout(
      commandTimeoutSec,
      clamp(cfg?.verification?.qualityGateTimeoutSec, 10, 3600, 900),
    ),
    omegaMaxRunDurationMs: clamp(cfg?.omega?.maxRunDurationMs, 1_000, 3_600_000, d.omegaMaxRunDurationMs),
    maxHandoffs: 1, // doc 01 §4.6: scout → planner only
  };
}
