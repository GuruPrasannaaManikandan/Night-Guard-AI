import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ulid } from 'ulid';
import { computeConfigHash, ConfigLoader } from '../../config/ConfigLoader.js';
import { STATE_SCHEMA_VERSION } from '../../contracts/index.js';
import type {
  EventBus,
  EventInput,
  ExecutionEvent,
  MaintenanceSession,
  PrSummary,
  Result,
  RunId,
  RunOptions,
  RunState,
  StateStore,
  WorkflowKind,
} from '../../contracts/index.js';
import { newRunId } from '../../contracts/ids.js';
import { fail, makeError, ok } from '../../core/errors.js';
import { OctokitGitHubAdapter } from '../../integrations/github/GitHubAdapter.js';
import { EventLogSink } from '../../logging/EventLogSink.js';
import { createRunLogger, reportError } from '../../logging/Logger.js';
import { exitCodeFor, resolveLimits, runSession as defaultRunSession } from '../../orchestration/index.js';
import { Diagnoser } from '../../pr-monitoring/Diagnoser.js';
import { FailureAnalyzer } from '../../pr-monitoring/FailureAnalyzer.js';
import { PrMonitor } from '../../pr-monitoring/PrMonitor.js';
import { buildPrSummary } from '../../pr-monitoring/PrSummary.js';
import { DefaultBranchDetector } from '../../repository/BranchDetector.js';
import { defaultGit } from '../../repository/git.js';
import { LocalRepositoryAdapter } from '../../repository/RepositoryAdapter.js';
import { DefaultRepositoryScanner } from '../../repository/RepositoryScanner.js';
import { spawnDetached as defaultSpawnDetached } from '../../runtime/Detach.js';
import { CRON_NOT_IMPLEMENTED, parseStartAt, Scheduler } from '../../runtime/Scheduler.js';
import { SessionManager } from '../../runtime/SessionManager.js';
import { defaultCliIo } from '../deps.js';
import type { CliDeps } from '../deps.js';
import { EXIT_CONFIG_OR_PREREQ, EXIT_FAILED, EXIT_OK, EXIT_SIGINT, EXIT_USAGE } from '../exitCodes.js';
import type { ExitCode } from '../exitCodes.js';
import { resolveRunsDir } from '../runLocator.js';
import { runDoctorChecks } from './doctor.js';

export interface RunCommandOptions {
  unattended?: boolean;
  detach?: boolean;
  internalChild?: boolean;
  runId?: string;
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

const VALID_WORKFLOWS = new Set<WorkflowKind>(['tech_debt', 'pr_monitoring', 'flaky_tests', 'dependencies']);

export function generateRunId(now: Date = new Date()): RunId {
  return newRunId(now);
}

function updateRunIndex(
  runsDir: string,
  entry: { runId: RunId; state: MaintenanceSession['state']; startedAt: string },
): void {
  mkdirSync(runsDir, { recursive: true });
  const indexPath = join(runsDir, 'index.json');
  let entries: { runId: RunId; state: MaintenanceSession['state']; startedAt: string }[] = [];
  if (existsSync(indexPath)) {
    try {
      const parsed = JSON.parse(readFileSync(indexPath, 'utf8'));
      if (Array.isArray(parsed)) {
        entries = parsed;
      }
    } catch (e) {
      reportError(e, undefined, { component: 'cli/run', operation: 'updateRunIndex' });
      entries = [];
    }
  }
  const idx = entries.findIndex((e) => e.runId === entry.runId);
  if (idx >= 0) {
    entries[idx] = entry;
  } else {
    entries.push(entry);
  }
  const tmp = `${indexPath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(entries, null, 2)}\n`, 'utf8');
  renameSync(tmp, indexPath);
}

function createLightweightRunStore(
  runsDir: string,
  activeWorkflows: WorkflowKind[],
): Pick<StateStore, 'createRun' | 'load' | 'update' | 'listRuns' | 'readEvents' | 'writeArtifact'> {
  const states = new Map<RunId, RunState>();

  const persistState = (state: RunState): void => {
    const runDir = join(runsDir, state.session.runId);
    mkdirSync(runDir, { recursive: true });
    const statePath = join(runDir, 'state.json');
    const tmp = `${statePath}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    renameSync(tmp, statePath);
    updateRunIndex(runsDir, {
      runId: state.session.runId,
      state: state.session.state,
      startedAt: state.session.startedAt,
    });
  };

  return {
    async createRun(session: MaintenanceSession): Promise<RunState> {
      const now = session.startedAt;
      const state: RunState = {
        schemaVersion: STATE_SCHEMA_VERSION,
        session,
        workflows: activeWorkflows.map((kind) => ({
          workflowId: `${session.runId}:${kind}`,
          runId: session.runId,
          kind,
          state: 'running',
          taskIds: [],
        })),
        tasks: {},
        agents: {
          scout: { agentId: 'scout', status: 'idle', updatedAt: now },
          planner: { agentId: 'planner', status: 'idle', updatedAt: now },
          repair: { agentId: 'repair', status: 'idle', updatedAt: now },
          verifier: { agentId: 'verifier', status: 'idle', updatedAt: now },
          reporter: { agentId: 'reporter', status: 'idle', updatedAt: now },
        },
        plans: {},
        issues: {},
        discoveries: {},
        lastCheckpointSeq: 0,
        updatedAt: now,
      };
      states.set(session.runId, state);
      persistState(state);
      return state;
    },
    async load(runId: RunId): Promise<Result<RunState>> {
      const cached = states.get(runId);
      if (cached) return ok(cached);
      const statePath = join(runsDir, runId, 'state.json');
      if (!existsSync(statePath)) {
        return fail(makeError('RUN_NOT_FOUND', `Run ${runId} not found`, 'cli/run', 'load', { runId }));
      }
      return ok(JSON.parse(readFileSync(statePath, 'utf8')) as RunState);
    },
    async update(runId: RunId, mutate: (s: RunState) => void): Promise<RunState> {
      const loaded = await this.load(runId);
      if (!loaded.ok) throw new Error(loaded.error.message);
      const copy = structuredClone(loaded.value);
      mutate(copy);
      copy.updatedAt = new Date().toISOString();
      states.set(runId, copy);
      persistState(copy);
      return copy;
    },
    async listRuns() {
      return Array.from(states.values()).map((s) => ({
        runId: s.session.runId,
        state: s.session.state,
        startedAt: s.session.startedAt,
      }));
    },
    async *readEvents(runId: RunId, opts?: { afterSeq?: number }): AsyncIterable<ExecutionEvent> {
      const eventsPath = join(runsDir, runId, 'events.jsonl');
      if (!existsSync(eventsPath)) return;
      const lines = readFileSync(eventsPath, 'utf8')
        .split(/\r?\n/)
        .filter((l) => l.trim().length > 0);
      for (const line of lines) {
        try {
          const ev = JSON.parse(line) as ExecutionEvent;
          if (opts?.afterSeq !== undefined && ev.seq <= opts.afterSeq) continue;
          yield ev;
        } catch (e) {
          reportError(e, undefined, { component: 'cli/run', operation: 'readEvents', runId });
        }
      }
    },
    async writeArtifact(runId: RunId, relPath: string, data: unknown): Promise<Result<string>> {
      const full = join(runsDir, runId, relPath);
      mkdirSync(dirname(full), { recursive: true });
      const tmp = `${full}.tmp-${process.pid}-${Date.now()}`;
      writeFileSync(tmp, typeof data === 'string' ? data : `${JSON.stringify(data, null, 2)}\n`, 'utf8');
      renameSync(tmp, full);
      return ok(full);
    },
  };
}

function buildDetachedChildArgs(options: RunCommandOptions): string[] {
  const args: string[] = [];
  if (options.configPath) args.push('--config', options.configPath);
  if (options.runsDir) args.push('--runs-dir', options.runsDir);
  if (options.logLevel) args.push('--log-level', options.logLevel);
  args.push('run');
  if (options.unattended) args.push('--unattended');
  if (options.maxTasks !== undefined) args.push('--max-tasks', String(options.maxTasks));
  if (options.maxDuration !== undefined) args.push('--max-duration', String(options.maxDuration));
  if (options.workflows) args.push('--workflows', options.workflows);
  if (options.dryRun) args.push('--dry-run');
  if (options.startAt) args.push('--start-at', options.startAt);
  return args;
}

function defaultCliEntryPath(): string {
  const here = fileURLToPath(import.meta.url);
  // src/cli/commands/run.ts -> src/cli.ts ; dist/cli/commands/run.js -> dist/cli.js
  return resolve(dirname(here), '..', '..', here.endsWith('.ts') ? 'cli.ts' : 'cli.js');
}

function normalizeExitCode(code: number): ExitCode {
  if (
    code === 0 ||
    code === 1 ||
    code === 2 ||
    code === 3 ||
    code === 4 ||
    code === 5 ||
    code === 6 ||
    code === 130
  ) {
    return code;
  }
  return EXIT_FAILED;
}

export async function runStartCommand(options: RunCommandOptions, deps: CliDeps = {}): Promise<ExitCode> {
  const cwd = deps.cwd ?? process.cwd();
  const env = deps.env ?? process.env;
  const io = deps.io ?? defaultCliIo;

  // F73 / §4.2: --cron is deferred (P2) -> exit 2
  if (options.cron) {
    if (options.json) {
      io.stdout(
        JSON.stringify({ ok: false, code: 'NOT_IMPLEMENTED', message: CRON_NOT_IMPLEMENTED.message }),
      );
    } else {
      io.stderr(CRON_NOT_IMPLEMENTED.message);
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

  // F73: validate --start-at using PR #2's parseStartAt (requires explicit timezone offset & future time)
  let startAtDate: Date | undefined;
  if (options.startAt) {
    const nowDate = deps.now ? new Date(deps.now()) : new Date();
    const parsedAt = parseStartAt(options.startAt, nowDate);
    if (!parsedAt.ok) {
      if (options.json) {
        io.stdout(JSON.stringify({ ok: false, error: parsedAt.error }));
      } else {
        io.stderr(`[${parsedAt.error.code}] ${parsedAt.error.message}`);
      }
      return EXIT_CONFIG_OR_PREREQ;
    }
    startAtDate = parsedAt.value;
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

  const isPrMonitoringOnly = activeWorkflows.length === 1 && activeWorkflows[0] === 'pr_monitoring';
  const isOrchestratedRun = !options.dryRun && !isPrMonitoringOnly;

  // Fail fast if a full orchestrated run is requested without runtime composition wired
  // (never print "started" or exit 0 on a no-op!).
  if (isOrchestratedRun && !deps.runSession && !deps.runServices) {
    const msg =
      '[NOT_IMPLEMENTED] Full maintenance workflow execution requires composed runtime services (WorkflowEngine / RunServices). Pass --dry-run or --workflows pr_monitoring, or run from the integrated composition root.';
    if (options.json) {
      io.stdout(JSON.stringify({ ok: false, code: 'NOT_IMPLEMENTED', message: msg }));
    } else {
      io.stderr(msg);
    }
    return EXIT_USAGE;
  }

  // Run doctor prerequisite checks BEFORE writing any 'running' state (F90)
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
      io.stdout(JSON.stringify({ ok: false, code: 'PREREQUISITES_FAILED', failedChecks }));
    } else {
      io.stderr(`Prerequisite doctor checks failed (no run started): ${summary}`);
    }
    return EXIT_CONFIG_OR_PREREQ;
  }

  // Connect repository & require resolved default branch (F04: BRANCH_UNKNOWN refuses to start)
  const git = deps.git ?? defaultGit;
  const repoAdapter = new LocalRepositoryAdapter(git);
  const repoPath = resolve(cwd, config.repository.path);
  const connectRes = await repoAdapter.connect(repoPath);
  if (!connectRes.ok) {
    if (options.json) {
      io.stdout(JSON.stringify({ ok: false, error: connectRes.error }));
    } else {
      io.stderr(`[${connectRes.error.code}] ${connectRes.error.message}`);
    }
    return EXIT_CONFIG_OR_PREREQ;
  }
  const repoCtx = connectRes.value;

  const branchDetector = new DefaultBranchDetector(git);
  const branchRes = await branchDetector.detect(repoCtx, {
    defaultBranchOverride: config.repository.defaultBranchOverride,
  });
  if (!branchRes.ok) {
    if (options.json) {
      io.stdout(JSON.stringify({ ok: false, error: branchRes.error }));
    } else {
      io.stderr(`[${branchRes.error.code}] ${branchRes.error.message}`);
    }
    return EXIT_CONFIG_OR_PREREQ;
  }
  const baseSha = branchRes.value.defaultBranchSha;

  const runsDir = resolveRunsDir(cwd, options.runsDir, env['NIGHTGUARD_RUNS_DIR'], config.logging.runsDir);
  const locksDir = resolve(cwd, '.nightguard', 'locks');

  // F74: --detach parent spawns detached child with `--internal-child --run-id <id>` and waits for session.started
  if (options.detach && !options.internalChild) {
    const runId = options.runId ?? newRunId();
    const logPath = join(runsDir, runId, 'night-shift.log');
    const detachFn = deps.spawnDetached ?? defaultSpawnDetached;
    const detachStore = deps.store ?? createLightweightRunStore(runsDir, activeWorkflows);

    const spawned = await detachFn(
      {
        runId,
        entry: deps.cliEntryPath ?? defaultCliEntryPath(),
        args: buildDetachedChildArgs(options),
        logPath,
        cwd,
        env: env as NodeJS.ProcessEnv,
      },
      detachStore,
    );

    if (!spawned.ok) {
      if (options.json) {
        io.stdout(JSON.stringify({ ok: false, runId, error: spawned.error }));
      } else {
        io.stderr(`[${spawned.error.code}] ${spawned.error.message}`);
      }
      return normalizeExitCode(exitCodeFor(spawned.error));
    }

    if (options.json) {
      io.stdout(JSON.stringify({ runId, pid: spawned.value.pid, logPath }));
    } else {
      io.stdout(`Run ${runId} started (detached pid ${spawned.value.pid})`);
      io.stdout(`Log: ${logPath}`);
    }
    return EXIT_OK;
  }

  const runOptions: RunOptions = {
    unattended: Boolean(options.unattended),
    detach: Boolean(options.detach),
    maxDurationMinutes: config.limits.maxDurationMinutes,
    maxTasks: config.limits.maxTasksPerRun,
    dryRun: Boolean(options.dryRun),
    ...(startAtDate ? { startAt: startAtDate.toISOString() } : {}),
    workflows: activeWorkflows,
  };

  // Path A: Real orchestrated workflow via PR #2 runSession (C18)
  if (isOrchestratedRun && (deps.runSession || deps.runServices)) {
    const runSessionFn = deps.runSession ?? defaultRunSession;
    const store = deps.store ?? deps.runServices?.store;
    if (!store) {
      io.stderr('[CONFIG_INVALID] StateStore is required to execute runSession.');
      return EXIT_CONFIG_OR_PREREQ;
    }

    const subscribers = new Set<(e: ExecutionEvent) => void>();
    const bus: EventBus = {
      async emit(input: EventInput): Promise<ExecutionEvent> {
        const stored = await store.appendEvent({
          ...input,
          eventId: ulid(),
          seq: 0,
          ts: new Date().toISOString(),
        });
        for (const fn of subscribers) fn(stored);
        return stored;
      },
      subscribe(fn: (e: ExecutionEvent) => void): () => void {
        subscribers.add(fn);
        return () => subscribers.delete(fn);
      },
    };

    const outcome = await runSessionFn({
      store,
      bus,
      locksDir,
      runsDir,
      session: {
        repositoryId: repoCtx.repositoryId,
        baseSha,
        options: runOptions,
        configHash: computeConfigHash(config),
        ...(options.runId ? { runId: options.runId } : {}),
      },
      ...(startAtDate ? { startAt: startAtDate } : {}),
      prepare: {
        services: deps.runServices!,
        omega: {
          model: env['OMEGA_MODEL'] ?? config.omega.model,
          storeDir: resolve(cwd, config.omega.storeDir),
          maxRunDurationMs: config.omega.maxRunDurationMs,
        },
        limits: resolveLimits(config),
        tirionSecretEnv: ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'TIRION_CREDENTIALS_JSON'],
        discoverInputs: {
          repositoryPath: repoPath,
          exclude: [...config.repository.exclude],
          branch: branchRes.value.defaultBranch,
        },
      },
      onStarted: (startedRunId) => {
        const logPath = join(runsDir, startedRunId, 'night-shift.log');
        if (options.json) {
          io.stdout(JSON.stringify({ runId: startedRunId, pid: process.pid, logPath }));
        } else {
          io.stdout(`Run ${startedRunId} started`);
          io.stdout(`Log: ${logPath}`);
        }
      },
    });

    if (outcome.exitCode !== 0 && outcome.error) {
      if (options.json) {
        io.stdout(JSON.stringify({ ok: false, runId: outcome.runId, error: outcome.error }));
      } else {
        io.stderr(`[${outcome.error.code}] ${outcome.error.message}`);
      }
    }
    return normalizeExitCode(outcome.exitCode);
  }

  // Path B: --dry-run or --workflows pr_monitoring — still uses PR #2's atomic SessionManager lock + Scheduler!
  const runId = options.runId ?? newRunId();
  const runDir = join(runsDir, runId);
  const eventsPath = join(runDir, 'events.jsonl');
  mkdirSync(runDir, { recursive: true });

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
  const listeners = new Set<(e: ExecutionEvent) => void>();
  const bus: EventBus = {
    async emit(e: EventInput): Promise<ExecutionEvent> {
      seq += 1;
      const full: ExecutionEvent = {
        ...e,
        eventId: ulid(),
        seq,
        ts: new Date().toISOString(),
      };
      appendFileSync(eventsPath, `${JSON.stringify(full)}\n`, 'utf8');
      sink.handleEvent(full);
      for (const fn of listeners) fn(full);
      return full;
    },
    subscribe(fn: (e: ExecutionEvent) => void): () => void {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };

  const store = createLightweightRunStore(runsDir, activeWorkflows);
  const sessions = new SessionManager({ store, bus, locksDir });
  const created = await sessions.create({
    repositoryId: repoCtx.repositoryId,
    baseSha,
    options: runOptions,
    configHash: computeConfigHash(config),
    runId,
  });

  if (!created.ok) {
    await logger.flush();
    if (options.json) {
      io.stdout(JSON.stringify({ ok: false, error: created.error }));
    } else {
      io.stderr(`[${created.error.code}] ${created.error.message}`);
    }
    return normalizeExitCode(exitCodeFor(created.error));
  }

  const logPath = sink.getHumanLogPath();

  try {
    // Honour --start-at wait (abortable on SIGINT/SIGTERM)
    if (startAtDate) {
      const ac = new AbortController();
      const onSig = (): void => ac.abort(new Error('SIGINT'));
      process.once('SIGINT', onSig);
      process.once('SIGTERM', onSig);
      try {
        const scheduler = new Scheduler({ bus, now: deps.now });
        await scheduler.waitUntil(runId, startAtDate, ac.signal);
      } catch (e) {
        reportError(e, logger, { component: 'cli/run', operation: 'waitUntil', runId });
        await store.update(runId, (s) => {
          s.session.state = 'stopped';
          s.session.endedAt = new Date().toISOString();
        });
        await bus.emit({
          runId,
          type: 'session.stopped',
          status: 'info',
          data: { reason: 'SIGINT during scheduled wait' },
        });
        await logger.flush();
        return EXIT_SIGINT;
      } finally {
        process.off('SIGINT', onSig);
        process.off('SIGTERM', onSig);
      }
    }

    await store.update(runId, (s) => {
      s.session.state = 'running';
    });

    if (options.json) {
      io.stdout(JSON.stringify({ runId, pid: process.pid, logPath }));
    } else {
      io.stdout(`Run ${runId} started`);
      io.stdout(`Log: ${logPath}`);
    }

    if (isPrMonitoringOnly) {
      const gh = deps.githubAdapterFactory
        ? deps.githubAdapterFactory(env['GITHUB_TOKEN'])
        : new OctokitGitHubAdapter({ token: env['GITHUB_TOKEN'] });

      const ghRepoRes = await gh.getRepository(repoCtx);
      if (!ghRepoRes.ok) {
        logger.logError(ghRepoRes.error, { component: 'cli/run', operation: 'pr_monitoring.getRepository' });
        await store.update(runId, (s) => {
          s.session.state = 'failed';
          s.session.endedAt = new Date().toISOString();
          s.workflows = s.workflows.map((w) => ({ ...w, state: 'failed' }));
        });
        await bus.emit({
          runId,
          type: 'session.failed_to_start',
          status: 'failed',
          error: ghRepoRes.error,
          data: { error: ghRepoRes.error },
        });
        io.stderr(`[${ghRepoRes.error.code}] ${ghRepoRes.error.message}`);
        await logger.flush();
        return EXIT_FAILED;
      }

      const monitor = new PrMonitor(gh);
      const pollRes = await monitor.poll(ghRepoRes.value.fullName, {
        snapshotPath: join(runDir, 'pr-snapshot.json'),
        fetchChecks: true,
        eventBus: bus,
        runId,
      });

      if (!pollRes.ok) {
        logger.logError(pollRes.error, { component: 'cli/run', operation: 'pr_monitoring.poll' });
        await store.update(runId, (s) => {
          s.session.state = 'failed';
          s.session.endedAt = new Date().toISOString();
          s.workflows = s.workflows.map((w) => ({ ...w, state: 'failed' }));
        });
        await bus.emit({
          runId,
          type: 'pr.failed',
          status: 'failed',
          error: pollRes.error,
          data: { reason: pollRes.error.message, code: pollRes.error.code },
        });
        io.stderr(`[${pollRes.error.code}] ${pollRes.error.message}`);
        await logger.flush();
        return EXIT_FAILED;
      }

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

      await store.writeArtifact(runId, 'pr-summaries.json', summaries);
      await store.update(runId, (s) => {
        s.session.state = 'completed';
        s.session.endedAt = new Date().toISOString();
        s.workflows = s.workflows.map((w) => ({ ...w, state: 'completed' }));
      });
      await bus.emit({
        runId,
        type: 'session.completed',
        status: 'succeeded',
        data: { summary: 'pr_monitoring completed (F20-F22 repair deferred)' },
      });
    } else if (options.dryRun) {
      const scanner = new DefaultRepositoryScanner({ eventBus: bus });
      const scan = await scanner.scan(repoCtx, { exclude: config.repository.exclude, runId });
      await store.update(runId, (s) => {
        s.session.state = 'completed';
        s.session.endedAt = new Date().toISOString();
        s.workflows = s.workflows.map((w) => ({ ...w, state: 'completed' }));
      });
      await bus.emit({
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
    await store.update(runId, (s) => {
      s.session.state = 'failed';
      s.session.endedAt = new Date().toISOString();
    });
    await logger.flush();
    return EXIT_FAILED;
  } finally {
    await sessions.release(repoCtx.repositoryId, runId);
  }
}
