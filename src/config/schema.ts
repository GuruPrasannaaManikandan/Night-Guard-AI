import { z } from 'zod';
import { HARD_CAPS } from '../contracts/config.js';
import type { NightGuardConfig as ContractNightGuardConfig } from '../contracts/config.js';
import { DEFAULT_CONFIG, DEFAULT_EXCLUDES, DEFAULT_PROTECTED_PATHS } from './defaults.js';

const SHELL_METACHAR_REGEX = /[;|&><$`]/;

const SafeCommandStringSchema = z.string().refine((val) => !SHELL_METACHAR_REGEX.test(val), {
  message: 'Command must not contain shell metacharacters (;, |, &, >, <, $, `). Example: "npm run build"',
});

export const RepositoryConfigSchema = z
  .object({
    path: z.string().min(1).default(DEFAULT_CONFIG.repository.path),
    exclude: z.array(z.string()).default([...DEFAULT_EXCLUDES]),
    protectedPaths: z.array(z.string()).default([...DEFAULT_PROTECTED_PATHS]),
    defaultBranchOverride: z.string().min(1).optional(),
  })
  .strict();

export const WorkflowTogglesSchema = z
  .object({
    tech_debt: z.boolean().default(DEFAULT_CONFIG.workflows.tech_debt),
    pr_monitoring: z.boolean().default(DEFAULT_CONFIG.workflows.pr_monitoring),
    flaky_tests: z.boolean().default(DEFAULT_CONFIG.workflows.flaky_tests),
    dependencies: z.boolean().default(DEFAULT_CONFIG.workflows.dependencies),
  })
  .strict();

export const SonarConfigSchema = z
  .object({
    baseUrl: z.url().default(DEFAULT_CONFIG.sonar.baseUrl),
    organization: z.string().default(DEFAULT_CONFIG.sonar.organization),
    projectKey: z.string().default(DEFAULT_CONFIG.sonar.projectKey),
    analysisMode: z.enum(['branch', 'pull_request']).default(DEFAULT_CONFIG.sonar.analysisMode),
    issueFilter: z
      .object({
        types: z
          .array(z.enum(['CODE_SMELL', 'BUG', 'VULNERABILITY', 'SECURITY_HOTSPOT']))
          .default([...DEFAULT_CONFIG.sonar.issueFilter.types]),
        severities: z
          .array(z.enum(['BLOCKER', 'CRITICAL', 'MAJOR', 'MINOR', 'INFO']))
          .default([...DEFAULT_CONFIG.sonar.issueFilter.severities]),
        rules: z.array(z.string()).default([]),
      })
      .strict()
      .default({
        types: [...DEFAULT_CONFIG.sonar.issueFilter.types],
        severities: [...DEFAULT_CONFIG.sonar.issueFilter.severities],
        rules: [],
      }),
  })
  .strict();

export const GitHubConfigSchema = z
  .object({
    draftPullRequests: z.boolean().default(DEFAULT_CONFIG.github.draftPullRequests),
    createPullRequests: z.boolean().default(DEFAULT_CONFIG.github.createPullRequests),
  })
  .strict();

export const OmegaConfigSchema = z
  .object({
    model: z.string().min(1).default(DEFAULT_CONFIG.omega.model),
    maxRunDurationMs: z.number().int().positive().default(DEFAULT_CONFIG.omega.maxRunDurationMs),
    storeDir: z.string().min(1).default(DEFAULT_CONFIG.omega.storeDir),
  })
  .strict();

export const TirionConfigSchema = z
  .object({
    binary: z.string().min(1).default(DEFAULT_CONFIG.tirion.binary),
    mode: z.literal('build').default(DEFAULT_CONFIG.tirion.mode),
    permissionMode: z
      .enum(['fail-on-ask', 'allow-and-record'], {
        message: 'Must be "fail-on-ask" or "allow-and-record" ("auto-approve-ask" is forbidden for safety).',
      })
      .default(DEFAULT_CONFIG.tirion.permissionMode),
    timeoutSec: z
      .number()
      .int()
      .min(10)
      .max(HARD_CAPS.tirionTimeoutSec)
      .default(DEFAULT_CONFIG.tirion.timeoutSec),
    maxModelRequests: z.number().int().min(1).max(500).default(DEFAULT_CONFIG.tirion.maxModelRequests),
    extraArgs: z.array(z.string()).default([]),
  })
  .strict();

export const VerificationConfigSchema = z
  .object({
    buildCommand: SafeCommandStringSchema.optional().default(DEFAULT_CONFIG.verification.buildCommand),
    testCommand: SafeCommandStringSchema.optional().default(DEFAULT_CONFIG.verification.testCommand),
    junitPath: z.string().min(1).optional(),
    regression: z.boolean().default(DEFAULT_CONFIG.verification.regression),
    commandTimeoutSec: z
      .number()
      .int()
      .min(10)
      .max(3600)
      .default(DEFAULT_CONFIG.verification.commandTimeoutSec),
    qualityGateTimeoutSec: z
      .number()
      .int()
      .min(30)
      .max(3600)
      .default(DEFAULT_CONFIG.verification.qualityGateTimeoutSec),
  })
  .strict();

export const ExecutionLimitsSchema = z
  .object({
    maxConcurrentTasks: z
      .number()
      .int()
      .min(1)
      .max(HARD_CAPS.maxConcurrentTasks)
      .default(DEFAULT_CONFIG.limits.maxConcurrentTasks),
    maxTasksPerRun: z
      .number()
      .int()
      .min(1)
      .max(HARD_CAPS.maxTasksPerRun)
      .default(DEFAULT_CONFIG.limits.maxTasksPerRun),
    maxAttempts: z
      .number()
      .int()
      .min(1)
      .max(HARD_CAPS.maxAttempts)
      .default(DEFAULT_CONFIG.limits.maxAttempts),
    maxDurationMinutes: z
      .number()
      .int()
      .min(1)
      .max(HARD_CAPS.maxDurationMinutes)
      .default(DEFAULT_CONFIG.limits.maxDurationMinutes),
    rediscoverEveryMinutes: z
      .number()
      .int()
      .min(1)
      .max(720)
      .default(DEFAULT_CONFIG.limits.rediscoverEveryMinutes),
    stopWhenIdle: z.boolean().default(DEFAULT_CONFIG.limits.stopWhenIdle),
  })
  .strict();

export const WorkspaceConfigSchema = z
  .object({
    dir: z.string().min(1).default(DEFAULT_CONFIG.workspace.dir),
    keepRejected: z.boolean().default(DEFAULT_CONFIG.workspace.keepRejected),
  })
  .strict();

export const LoggingConfigSchema = z
  .object({
    level: z.enum(['debug', 'info', 'warn', 'error']).default(DEFAULT_CONFIG.logging.level),
    runsDir: z.string().min(1).default(DEFAULT_CONFIG.logging.runsDir),
    maxLogFileMB: z.number().int().min(1).max(1024).default(DEFAULT_CONFIG.logging.maxLogFileMB),
  })
  .strict();

/** Aligned with Deeraj's FLAKY_HARD_MAX_RERUNS = 20. */
export const FLAKY_HARD_MAX_RERUNS = 20;

export const FlakyConfigSchema = z
  .object({
    maxReruns: z.number().int().min(1).max(FLAKY_HARD_MAX_RERUNS).default(DEFAULT_CONFIG.flaky.maxReruns),
    minRuns: z.number().int().min(2).max(50).default(DEFAULT_CONFIG.flaky.minRuns),
    verifyRuns: z.number().int().min(2).max(100).default(DEFAULT_CONFIG.flaky.verifyRuns),
  })
  .strict();

export const NightGuardConfigSchema = z
  .object({
    $schema: z.string().optional(),
    repository: RepositoryConfigSchema.default(() => RepositoryConfigSchema.parse({})),
    workflows: WorkflowTogglesSchema.default(() => WorkflowTogglesSchema.parse({})),
    sonar: SonarConfigSchema.default(() => SonarConfigSchema.parse({})),
    github: GitHubConfigSchema.default(() => GitHubConfigSchema.parse({})),
    omega: OmegaConfigSchema.default(() => OmegaConfigSchema.parse({})),
    tirion: TirionConfigSchema.default(() => TirionConfigSchema.parse({})),
    verification: VerificationConfigSchema.default(() => VerificationConfigSchema.parse({})),
    limits: ExecutionLimitsSchema.default(() => ExecutionLimitsSchema.parse({})),
    workspace: WorkspaceConfigSchema.default(() => WorkspaceConfigSchema.parse({})),
    logging: LoggingConfigSchema.default(() => LoggingConfigSchema.parse({})),
    flaky: FlakyConfigSchema.default(() => FlakyConfigSchema.parse({})),
  })
  .strict();

export type LoadedNightGuardConfig = Readonly<z.infer<typeof NightGuardConfigSchema>> &
  ContractNightGuardConfig;
export type WorkflowToggles = Readonly<z.infer<typeof WorkflowTogglesSchema>>;
export type ConfigLimits = Readonly<z.infer<typeof ExecutionLimitsSchema>>;
