/**
 * F78 Resource and Timeout Management: effective ExecutionLimits (D12) from config + run options, with
 * §11.1 hard caps re-asserted here (Agneay's config schema enforces them too; orchestration never trusts
 * a caller to have done so).
 */
import type { NightGuardConfig } from '../contracts/config.js';
import { HARD_CAPS } from '../contracts/config.js';
import type { ExecutionLimits, RunOptions } from '../contracts/orchestration.js';

export const DEFAULT_LIMITS: ExecutionLimits = {
  maxConcurrentTasks: 1,
  maxTasksPerRun: 20,
  maxAttempts: 2,
  maxDurationMinutes: 480,
  rediscoverEveryMinutes: 60,
  stopWhenIdle: true,
  tirionTimeoutSec: 900,
  commandTimeoutSec: 600,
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
    commandTimeoutSec: clamp(cfg?.verification?.commandTimeoutSec, 10, 3600, d.commandTimeoutSec),
    omegaMaxRunDurationMs: clamp(cfg?.omega?.maxRunDurationMs, 1_000, 3_600_000, d.omegaMaxRunDurationMs),
    maxHandoffs: 1, // doc 01 §4.6: scout → planner only
  };
}
