/**
 * D13 (recommended, pending Agneay's confirmation): the NightGuardConfig *type* lives in contracts because
 * all four modules read it; ConfigLoader (loading, precedence, secret scanning) stays Agneay's.
 * Shape and hard caps: INTEGRATION_MATRIX §11.1.
 */
import type { WorkflowKind } from './orchestration.js';
import type { RepositoryConfig } from './repository.js';

export interface NightGuardConfig {
  repository: RepositoryConfig;
  workflows: Record<WorkflowKind, boolean>;
  sonar: {
    baseUrl: string;
    organization: string;
    projectKey: string;
    analysisMode: 'branch' | 'pull_request';
    issueFilter: { types: string[]; severities: string[]; rules: string[] };
  };
  github: { draftPullRequests: boolean; createPullRequests: boolean };
  omega: { model: string; maxRunDurationMs: number; storeDir: string };
  tirion: {
    binary: string;
    mode: 'build';
    permissionMode: 'fail-on-ask' | 'allow-and-record';
    timeoutSec: number;
    maxModelRequests: number;
    extraArgs: string[];
  };
  verification: {
    buildCommand?: string;
    testCommand?: string;
    /** C27: runs in each fresh worktree first. Unset: detected from the lockfile. '': never. */
    installCommand?: string;
    /** JUnit report the test command writes, relative to the worktree: gives per-test results (doc 03 §2.2). */
    junitPath?: string;
    regression: boolean;
    commandTimeoutSec: number;
    qualityGateTimeoutSec: number;
  };
  limits: {
    maxConcurrentTasks: number;
    maxTasksPerRun: number;
    maxAttempts: number;
    maxDurationMinutes: number;
    rediscoverEveryMinutes: number;
    stopWhenIdle: boolean;
  };
  workspace: { dir: string; keepRejected: boolean };
  logging: { level: 'debug' | 'info' | 'warn' | 'error'; runsDir: string; maxLogFileMB: number };
  flaky: { maxReruns: number; minRuns: number; verifyRuns: number };
}

/** §11.1 hard caps, enforced by the config schema (Agneay) and re-asserted by orchestration (F78). */
export const HARD_CAPS = {
  maxConcurrentTasks: 3,
  maxAttempts: 5,
  maxTasksPerRun: 100,
  maxDurationMinutes: 720,
  tirionTimeoutSec: 3600,
} as const;
