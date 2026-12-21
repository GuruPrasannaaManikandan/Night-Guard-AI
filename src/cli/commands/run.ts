import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { ulid } from 'ulid';
import { computeConfigHash, ConfigLoader } from '../../config/ConfigLoader.js';
import {
  STATE_SCHEMA_VERSION,
  type ExecutionEvent,
  type MaintenanceSession,
  type PrSummary,
  type RunId,
  type RunOptions,
  type RunState,
  type WorkflowKind,
} from '../../contracts/index.js';
import { OctokitGitHubAdapter } from '../../integrations/github/GitHubAdapter.js';
import { EventLogSink } from '../../logging/EventLogSink.js';
import { createRunLogger, reportError } from '../../logging/Logger.js';
import { Diagnoser } from '../../pr-monitoring/Diagnoser.js';
import { FailureAnalyzer } from '../../pr-monitoring/FailureAnalyzer.js';
import { PrMonitor } from '../../pr-monitoring/PrMonitor.js';
import { buildPrSummary } from '../../pr-monitoring/PrSummary.js';
import { DefaultBranchDetector } from '../../repository/BranchDetector.js';
import { defaultGit } from '../../repository/git.js';
import { LocalRepositoryAdapter } from '../../repository/RepositoryAdapter.js';
import { DefaultRepositoryScanner } from '../../repository/RepositoryScanner.js';
import { defaultCliIo, type CliDeps } from '../deps.js';
import {
  EXIT_CONFIG_OR_PREREQ,
  EXIT_FAILED,
  EXIT_OK,
  EXIT_RUN_LOCKED,
  EXIT_USAGE,
  type ExitCode,
} from '../exitCodes.js';
import { resolveRunsDir } from '../runLocator.js';
import { runDoctorChecks } from './doctor.js';
import { checkActiveLock } from './resume.js';

export interface RunCommandOptions {
  unattended?: boolean;
  detach?: boolean;
  maxTasks?: number;
  maxDuration?: number;
  workflows?: string;
  dryRun?: boolean;
  startAt?: string;
  cron?: string;
  json?: boolean;
  configPath?: string;
  runsDir?: string;
  logLevel?: 'debug' | 'info' | 'warn' | 'error';
}

const VALID_WORKFLOWS = new Set<WorkflowKind>([
  'tech_debt',
  'pr_monitoring',
  'flaky_tests',
  'dependencies',
]);

export function generateRunId(now: Date = new Date()): RunId {
  const pad = (n: number): string => String(n).padStart(2, '0');
  const y = now.getUTCFullYear();
  const m = pad(now.getUTCMonth() + 1);
  const d = pad(now.getUTCDate());
  const hh = pad(now.getUTCHours());
  const mm = pad(now.getUTCMinutes());
  const ss = pad(now.getUTCSeconds());
  const hex = randomBytes(3).toString('hex');
  return `ng-${y}${m}${d}-${hh}${mm}${ss}-${hex}`;
}

function updateRunIndex(
  runsDir: string,
  entry: { runId: RunId; state: MaintenanceSession['state']; startedAt: string },
): void {
  const indexPath = join(runsDir, 'index.json');
  let entries: { runId: RunId; state: MaintenanceSession['state']; startedAt: string }[] = [];
  if (existsSync(indexPath)) {
    try {
      const parsed = JSON.parse(readFileSync(indexPath, 'utf8'));
      if (Array.isArray(parsed)) {
        entries = parsed;
      }
    } catch {
      entries = [];
    }
  }
  const idx = entries.findIndex((e) => e.runId === entry.runId);
  if (idx >= 0) {
    entries[idx] = entry;
  } else {
    entries.push(entry);
  }
  writeFileSync(indexPath, `${JSON.stringify(entries, null, 2)}\n`, 'utf8');
}

function appendEventToFile(eventsPath: string, event: ExecutionEvent): void {
  appendFileSync(eventsPath, `${JSON.stringify(event)}\n`, 'utf8');
}

export async function runStartCommand(
  options: RunCommandOptions,
  deps: CliDeps = {},
): Promise<ExitCode> {
  const cwd = deps.cwd ?? process.cwd();
  const env = deps.env ?? process.env;
  const io = deps.io ?? defaultCliIo;

  // F73 / §4.2: --cron is deferred (P2) -> exit 2
  if (options.cron) {
    const msg = 'scheduled cron execution is not implemented (P2). Use --start-at <ISO8601> for delayed start.';
    if (options.json) {
      io.stdout(JSON.stringify({ ok: false, code: 'NOT_IMPLEMENTED', message: msg }));
    } else {
      io.stderr(msg);
    }
    return EXIT_USAGE;
  }

  // Parse workflows list if provided
  let workflowsList: WorkflowKind[] | undefined;
  if (options.workflows) {
    const parsed = options.workflows
      .split(',')
      .map((w) => w.trim())
      .filter((w) => w.length > 0);
    const invalid = parsed.filter((w) => !VALID_WORKFLOWS.has(w as WorkflowKind));
    if (invalid.length > 0 || parsed.length === 0) {
      io.stderr(
        `Invalid --workflows value: "${options.workflows}". Allowed: tech_debt, pr_monitoring, flaky_tests, dependencies.`,
      );
      return EXIT_USAGE;
    }
    workflowsList = parsed as WorkflowKind[];
  }

  // Validate --start-at (F73)
  if (options.startAt) {
    const ts = Date.parse(options.startAt);
    if (Number.isNaN(ts) || ts <= Date.now()) {
      io.stderr(
        `[CONFIG_INVALID] Invalid or past --start-at timestamp: "${options.startAt}". Provide a future ISO-8601 timestamp.`,
      );
      return EXIT_CONFIG_OR_PREREQ;
    }
  }

  const loader = new ConfigLoader();
  const cfgRes = loader.load({
    cwd,
    env,
    cli: {
      configPath: options.configPath,
      runsDir: options.runsDir,
      logLevel: options.logLevel,
      maxTasks: options.maxTasks,
      maxDurationMinutes: options.maxDuration,
      workflows: workflowsList,
    },
    allowMissingDefault: false,
  });

  if (!cfgRes.ok) {
    if (options.json) {
      io.stdout(JSON.stringify({ ok: false, error: cfgRes.error }));
    } else {
      io.stderr(`[${cfgRes.error.code}] ${cfgRes.error.message}`);
    }
    return EXIT_CONFIG_OR_PREREQ;
  }

  const config = cfgRes.value;
  const activeWorkflows: WorkflowKind[] = workflowsList ?? [
    ...(config.workflows.tech_debt ? (['tech_debt'] as const) : []),
    ...(config.workflows.pr_monitoring ? (['pr_monitoring'] as const) : []),
    ...(config.workflows.flaky_tests ? (['flaky_tests'] as const) : []),
    ...(config.workflows.dependencies ? (['dependencies'] as const) : []),
  ];

  // Run doctor prerequisite checks BEFORE writing any 'running' state (F90)
  const isPrMonitoringOnly =
    activeWorkflows.length === 1 && activeWorkflows[0] === 'pr_monitoring';
  const doctorOnly = options.dryRun
    ? ['node', 'git', 'config', 'repo']
    : isPrMonitoringOnly
      ? ['node', 'git', 'config', 'repo', 'github.auth']
      : undefined;

  const doctorChecks = await runDoctorChecks(
    {
      only: doctorOnly,
      cwd,
      env,
      configPath: options.configPath,
    },
    deps,
  );
  const failedChecks = doctorChecks.filter((c) => c.required && c.status === 'fail');
  if (failedChecks.length > 0) {
    const summary = failedChecks.map((c) => `${c.id}: ${c.detail}`).join('; ');
    if (options.json) {
      io.stdout(
        JSON.stringify({
          ok: false,
          code: 'PREREQUISITES_FAILED',
          failedChecks,
        }),
      );
    } else {
      io.stderr(`Prerequisite doctor checks failed (no run started): ${summary}`);
    }
    return EXIT_CONFIG_OR_PREREQ;
  }

  // Connect repository & check branch + lock
  const git = deps.git ?? defaultGit;
  const repoAdapter = new LocalRepositoryAdapter(git);
  const repoPath = resolve(cwd, config.repository.path);
  const connectRes = await repoAdapter.connect(repoPath);
  if (!connectRes.ok) {
    io.stderr(`[${connectRes.error.code}] ${connectRes.error.message}`);
    return EXIT_CONFIG_OR_PREREQ;
  }
  const repoCtx = connectRes.value;

  const lock = checkActiveLock(cwd, repoCtx.repositoryId);
  if (lock.locked) {
    const msg = `[RUN_LOCKED] Another active run (${lock.runId ?? 'unknown'}, pid ${lock.pid}) is running for repository ${repoCtx.repositoryId}.`;
    if (options.json) {
      io.stdout(JSON.stringify({ ok: false, code: 'RUN_LOCKED', message: msg }));
    } else {
      io.stderr(msg);
    }
    return EXIT_RUN_LOCKED;
  }

  const branchDetector = new DefaultBranchDetector(git);
  const branchRes = await branchDetector.detect(repoCtx, {
    defaultBranchOverride: config.repository.defaultBranchOverride,
  });
  const baseSha = branchRes.ok ? branchRes.value.defaultBranchSha : '';

  const runId = generateRunId();
  const runsDir = resolveRunsDir(cwd, options.runsDir, env['NIGHTGUARD_RUNS_DIR'], config.logging.runsDir);
  const runDir = join(runsDir, runId);
  const locksDir = resolve(cwd, '.nightguard', 'locks');
  const lockPath = join(locksDir, `${repoCtx.repositoryId}.lock`);

  mkdirSync(runDir, { recursive: true });
  mkdirSync(locksDir, { recursive: true });
  writeFileSync(
    lockPath,
    JSON.stringify({ runId, pid: process.pid, repositoryId: repoCtx.repositoryId, acquiredAt: new Date().toISOString() }),
    'utf8',
  );

  const startedAt = new Date().toISOString();
  const runOptions: RunOptions = {
    unattended: Boolean(options.unattended),
    detach: Boolean(options.detach),
    maxDurationMinutes: config.limits.maxDurationMinutes,
    maxTasks: config.limits.maxTasksPerRun,
    dryRun: Boolean(options.dryRun),
    ...(options.startAt ? { startAt: options.startAt } : {}),
    workflows: activeWorkflows,
  };

  const session: MaintenanceSession = {
    runId,
    repositoryId: repoCtx.repositoryId,
    state: 'running',
    startedAt,
    baseSha,
    options: runOptions,
    configHash: computeConfigHash(config),
    host: {
      hostname: hostname(),
      pid: process.pid,
      platform: process.platform,
      node: process.versions.node,
    },
  };

  const state: RunState = {
    schemaVersion: STATE_SCHEMA_VERSION,
    session,
    workflows: activeWorkflows.map((kind) => ({
      workflowId: `${runId}:${kind}`,
      runId,
      kind,
      state: 'running',
      taskIds: [],
    })),
    tasks: {},
    agents: {
      scout: { agentId: 'scout', status: 'idle', updatedAt: startedAt },
      planner: { agentId: 'planner', status: 'idle', updatedAt: startedAt },
      repair: { agentId: 'repair', status: 'idle', updatedAt: startedAt },
      verifier: { agentId: 'verifier', status: 'idle', updatedAt: startedAt },
      reporter: { agentId: 'reporter', status: 'idle', updatedAt: startedAt },
    },
    plans: {},
    issues: {},
    lastCheckpointSeq: 0,
    updatedAt: startedAt,
  };

  const statePath = join(runDir, 'state.json');
  const eventsPath = join(runDir, 'events.jsonl');
  const logger = createRunLogger({
    runId,
    component: 'cli/run',
    level: config.logging.level,
    filePath: join(runDir, 'nightguard.jsonl'),
  });
  const sink = new EventLogSink({
    runId,
    runDir,
    logger,
    maxLogFileMB: config.logging.maxLogFileMB,
  });

  let seq = 0;
  const emitEvent = (
    e: Omit<ExecutionEvent, 'eventId' | 'seq' | 'ts'>,
  ): ExecutionEvent => {
    seq += 1;
    const full: ExecutionEvent = {
      ...e,
      eventId: ulid(),
      seq,
      ts: new Date().toISOString(),
    };
    appendEventToFile(eventsPath, full);
    sink.handleEvent(full);
    return full;
  };

  try {
    writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    updateRunIndex(runsDir, { runId, state: 'running', startedAt });
    emitEvent({
      runId,
      type: 'session.started',
      status: 'started',
      data: { options: runOptions, baseSha },
    });

    const logPath = sink.getHumanLogPath();
    if (options.json) {
      io.stdout(JSON.stringify({ runId, pid: process.pid, logPath }));
    } else {
      io.stdout(`Run ${runId} started`);
      io.stdout(`Log: ${logPath}`);
    }

    if (deps.workflowEngine) {
      await deps.workflowEngine.start(session);
    } else if (isPrMonitoringOnly) {
      // Execute Agneay's P1 PR monitoring pipeline (F16-F19, F23; F20-F22 deferred)
      const gh = deps.githubAdapterFactory
        ? deps.githubAdapterFactory(env['GITHUB_TOKEN'])
        : new OctokitGitHubAdapter({ token: env['GITHUB_TOKEN'] });
      const ghRepoRes = await gh.getRepository(repoCtx);
      if (ghRepoRes.ok) {
        const monitor = new PrMonitor(gh);
        const pollRes = await monitor.poll(ghRepoRes.value.fullName, {
          snapshotPath: join(runDir, 'pr-snapshot.json'),
          fetchChecks: true,
        });
        if (pollRes.ok) {
          const analyzer = new FailureAnalyzer(gh);
          const diagnoser = new Diagnoser();
          const summaries: PrSummary[] = [];

          for (const pr of pollRes.value.pullRequests) {
            const failedChecks = (pr.checks ?? []).filter((c) => c.status === 'failure');
            const failures = [];
            for (const check of failedChecks) {
              failures.push(await analyzer.analyze(check, { sha: pr.headSha, prNumber: pr.number }));
            }
            let diagnosis;
            if (failures[0]) {
              const diagRes = await diagnoser.diagnose(failures[0]);
              if (diagRes.ok) diagnosis = diagRes.value;
            }
            summaries.push(buildPrSummary({ pr, failures, diagnosis }));
          }

          writeFileSync(
            join(runDir, 'pr-summaries.json'),
            `${JSON.stringify(summaries, null, 2)}\n`,
            'utf8',
          );
        }
      }

      state.session.state = 'completed';
      state.session.endedAt = new Date().toISOString();
      state.workflows = state.workflows.map((w) => ({ ...w, state: 'completed' }));
      state.updatedAt = state.session.endedAt;
      writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
      updateRunIndex(runsDir, { runId, state: 'completed', startedAt });
      emitEvent({
        runId,
        type: 'session.completed',
        status: 'succeeded',
        data: { summary: 'pr_monitoring completed (F20-F22 repair deferred)' },
      });
    } else if (options.dryRun) {
      const scanner = new DefaultRepositoryScanner();
      const scan = await scanner.scan(repoCtx, { exclude: config.repository.exclude });
      emitEvent({
        runId,
        type: 'scan.completed',
        status: 'succeeded',
        data: {
          files: scan.files.length,
          manifests: scan.manifests.length,
          warnings: scan.warnings.length,
        },
      });
      state.session.state = 'completed';
      state.session.endedAt = new Date().toISOString();
      state.workflows = state.workflows.map((w) => ({ ...w, state: 'completed' }));
      state.updatedAt = state.session.endedAt;
      writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
      updateRunIndex(runsDir, { runId, state: 'completed', startedAt });
      emitEvent({
        runId,
        type: 'session.completed',
        status: 'succeeded',
        data: { summary: `dry-run completed (${scan.files.length} files scanned)` },
      });
    }

    await logger.flush();
    return EXIT_OK;
  } catch (e) {
    logger.logError(e, { component: 'cli/run', operation: 'runStartCommand' });
    state.session.state = 'failed';
    state.session.endedAt = new Date().toISOString();
    state.updatedAt = state.session.endedAt;
    writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    updateRunIndex(runsDir, { runId, state: 'failed', startedAt });
    await logger.flush();
    return EXIT_FAILED;
  } finally {
    if (existsSync(lockPath)) {
      try {
        unlinkSync(lockPath);
      } catch (e) {
        reportError(e, undefined, { component: 'cli/run', operation: 'releaseLock', details: { lockPath } });
      }
    }
  }
}
