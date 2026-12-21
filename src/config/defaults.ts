export const DEFAULT_EXCLUDES: readonly string[] = [
  '.git',
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.nightguard',
];

export const DEFAULT_PROTECTED_PATHS: readonly string[] = [
  '.github/**',
  '**/*.lock',
  '**/.env*',
];

export const DEFAULT_CONFIG = {
  repository: {
    path: '.',
    exclude: [...DEFAULT_EXCLUDES],
    protectedPaths: [...DEFAULT_PROTECTED_PATHS],
  },
  workflows: {
    tech_debt: true,
    pr_monitoring: false,
    flaky_tests: false,
    dependencies: false,
  },
  sonar: {
    baseUrl: 'https://sonarcloud.io',
    organization: '',
    projectKey: '',
    analysisMode: 'branch' as const,
    issueFilter: {
      types: ['CODE_SMELL', 'BUG'] as ('CODE_SMELL' | 'BUG' | 'VULNERABILITY' | 'SECURITY_HOTSPOT')[],
      severities: ['MAJOR', 'CRITICAL', 'MINOR'] as ('BLOCKER' | 'CRITICAL' | 'MAJOR' | 'MINOR' | 'INFO')[],
      rules: [] as string[],
    },
  },
  github: {
    draftPullRequests: true,
    createPullRequests: true,
  },
  omega: {
    model: 'openai:gpt-4o-mini',
    maxRunDurationMs: 600_000,
    storeDir: '.nightguard/omega',
  },
  tirion: {
    binary: 'tirion',
    mode: 'build' as const,
    permissionMode: 'fail-on-ask' as const,
    timeoutSec: 900,
    maxModelRequests: 60,
    extraArgs: [] as string[],
  },
  verification: {
    buildCommand: 'npm run build',
    testCommand: 'npm test',
    regression: true,
    commandTimeoutSec: 600,
    qualityGateTimeoutSec: 900,
  },
  limits: {
    maxConcurrentTasks: 1,
    maxTasksPerRun: 20,
    maxAttempts: 2,
    maxDurationMinutes: 480,
    rediscoverEveryMinutes: 60,
    stopWhenIdle: false,
  },
  workspace: {
    dir: '.nightguard/worktrees',
    keepRejected: true,
  },
  logging: {
    level: 'info' as const,
    runsDir: 'runs',
    maxLogFileMB: 50,
  },
  flaky: {
    maxReruns: 5,
    minRuns: 5,
    verifyRuns: 10,
  },
} as const;
