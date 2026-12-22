import { z } from 'zod';
import { HARD_CAPS, type NightGuardConfig } from '../contracts/config.js';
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
    mode: z.enum(['build']).default(DEFAULT_CONFIG.tirion.mode),
    permissionMode: z
      .enum(['fail-on-ask', 'allow-and-record'], {
        error: 'Must be "fail-on-ask" or "allow-and-record" ("auto-approve-ask" is forbidden for safety).',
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
    // No defaults: without a value the target's own scripts decide (doc 03 §2.2). A default `npm run build`
    // would reject every repair in a repository that has no build script.
    buildCommand: SafeCommandStringSchema.optional(),
    testCommand: SafeCommandStringSchema.optional(),
    installCommand: SafeCommandStringSchema.optional(),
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

export const FlakyConfigSchema = z
  .object({
    maxReruns: z.number().int().min(1).max(20).default(DEFAULT_CONFIG.flaky.maxReruns),
    minRuns: z.number().int().min(2).max(50).default(DEFAULT_CONFIG.flaky.minRuns),
    verifyRuns: z.number().int().min(2).max(100).default(DEFAULT_CONFIG.flaky.verifyRuns),
  })
  .strict();

export const NightGuardConfigSchema = z
  .object({
    $schema: z.string().optional(),
    repository: RepositoryConfigSchema.prefault({}),
    workflows: WorkflowTogglesSchema.prefault({}),
    sonar: SonarConfigSchema.prefault({}),
    github: GitHubConfigSchema.prefault({}),
    omega: OmegaConfigSchema.prefault({}),
    tirion: TirionConfigSchema.prefault({}),
    verification: VerificationConfigSchema.prefault({}),
    limits: ExecutionLimitsSchema.prefault({}),
    workspace: WorkspaceConfigSchema.prefault({}),
    logging: LoggingConfigSchema.prefault({}),
    flaky: FlakyConfigSchema.prefault({}),
  })
  .strict();

/** What the schema produces satisfies the shared NightGuardConfig type; checked here at compile time. */
export const parseNightGuardConfig = (
  input: unknown,
): { success: true; data: NightGuardConfig } | { success: false; error: z.ZodError } =>
  NightGuardConfigSchema.safeParse(input);
export type { NightGuardConfig };

/** Source of schemas/nightguard.config.schema.json: what may be written in the file, defaults left out. */
export const nightGuardConfigJsonSchema = (): Record<string, unknown> =>
  z.toJSONSchema(NightGuardConfigSchema, { target: 'draft-7', io: 'input' }) as Record<string, unknown>;
