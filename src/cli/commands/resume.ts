import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ulid } from 'ulid';
import { ConfigLoader } from '../../config/ConfigLoader.js';
import type {
  Checkpoint,
  EventBus,
  EventInput,
  ExecutionEvent,
  RecoveryRecord,
  Result,
  RunState,
  TaskId,
} from '../../contracts/index.js';
import { fail, makeError, ok } from '../../core/errors.js';
import {
  exitCodeFor,
  resolveLimits,
  resumeSession as defaultResumeSession,
} from '../../orchestration/index.js';
import { SessionManager } from '../../runtime/SessionManager.js';
import { defaultCliIo } from '../deps.js';
import type { CliDeps } from '../deps.js';
import {
  EXIT_CONFIG_OR_PREREQ,
  EXIT_FAILED,
  EXIT_NOT_FOUND,
  EXIT_OK,
  EXIT_RUN_LOCKED,
  EXIT_STATE_CORRUPT,
  EXIT_USAGE,
} from '../exitCodes.js';
import type { ExitCode } from '../exitCodes.js';
import { loadValidatedRunState, resolveRunsDir } from '../runLocator.js';

export interface ResumeCommandOptions {
  runId?: string;
  dryRun?: boolean;
  detach?: boolean;
  json?: boolean;
  runsDir?: string;
  configPath?: string;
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

function buildReadOnlyRecoveryPlan(runsDir: string, state: RunState): Result<RecoveryRecord> {
  const runId = state.session.runId;
  const runDir = join(runsDir, runId);
  const checkpointsDir = join(runDir, 'checkpoints');

  let fromCheckpointSeq = state.lastCheckpointSeq;
  if (existsSync(checkpointsDir)) {
    const ckFiles = readdirSync(checkpointsDir)
      .filter((f) => /^\d+\.json$/.test(f))
      .sort((a, b) => Number.parseInt(b, 10) - Number.parseInt(a, 10));
    const latestFile = ckFiles[0];
    if (latestFile) {
      try {
        const ck = JSON.parse(readFileSync(join(checkpointsDir, latestFile), 'utf8')) as Checkpoint;
        fromCheckpointSeq = ck.seq;
        const snapshotPath = join(checkpointsDir, `${ck.seq}.state.json`);
        if (existsSync(snapshotPath) && ck.stateSha256) {
          const digest = createHash('sha256').update(readFileSync(snapshotPath)).digest('hex');
          if (digest !== ck.stateSha256) {
            return fail(
              makeError(
                'RECOVERY_UNSAFE',
                `Checkpoint #${ck.seq} state snapshot hash mismatch (expected ${ck.stateSha256}, actual ${digest}). Refusing unsafe recovery.`,
                'cli/resume',
                'plan',
                { runId },
              ),
            );
          }
        }
      } catch (e) {
        return fail(
          makeError(
            'RECOVERY_UNSAFE',
            `Corrupt checkpoint file ${latestFile}: ${e instanceof Error ? e.message : String(e)}`,
            'cli/resume',
            'plan',
            { runId },
          ),
        );
      }
    }
  }

  const completed: TaskId[] = [];
  const toResume: RecoveryRecord['toResume'] = [];
  const needsHuman: RecoveryRecord['needsHuman'] = [];

  for (const task of Object.values(state.tasks)) {
    switch (task.state) {
      case 'accepted':
      case 'failed':
      case 'skipped':
      case 'cancelled':
      case 'awaiting_human_review':
        completed.push(task.taskId);
        break;
      case 'assigned':
      case 'running':
      case 'interrupted':
      case 'retry_pending':
      case 'queued':
        toResume.push({ taskId: task.taskId, action: 'restart_stage' });
        break;
      case 'verifying':
        toResume.push({ taskId: task.taskId, action: 'rerun_verification' });
        break;
      case 'rejected':
        if (task.attempt < task.maxAttempts) {
          toResume.push({ taskId: task.taskId, action: 'restart_stage' });
        } else {
          needsHuman.push({
            taskId: task.taskId,
            reason: task.stateReason ?? 'Task rejected with no attempts remaining',
          });
        }
        break;
    }
  }

  return ok({
    runId,
    recoveredAt: new Date().toISOString(),
    fromCheckpointSeq,
    completed,
    toResume,
    needsHuman,
    outcome: needsHuman.length > 0 ? 'partially_recovered' : 'recovered',
  });
}

function printRecoverySummary(
  io: typeof defaultCliIo,
  record: RecoveryRecord,
  options: { json?: boolean; dryRun?: boolean },
): void {
  if (options.json) {
    io.stdout(
      JSON.stringify(
        { ok: record.outcome !== 'failed', dryRun: Boolean(options.dryRun), recovery: record },
        null,
        2,
      ),
    );
    return;
  }

  io.stdout(`Recovery plan for ${record.runId} (from checkpoint #${record.fromCheckpointSeq}):`);
  io.stdout(`  Outcome: ${record.outcome}`);
  io.stdout(`  Completed preserved: ${record.completed.length}`);
  io.stdout(`  Tasks to resume: ${record.toResume.length}`);
  for (const item of record.toResume) {
    io.stdout(`    - ${item.taskId} (${item.action})`);
  }
  if (record.needsHuman.length > 0) {
    io.stdout(`  Needs human review: ${record.needsHuman.length}`);
    for (const h of record.needsHuman) {
      io.stdout(`    - ${h.taskId}: ${h.reason}`);
    }
  }
}

export async function runResumeCommand(options: ResumeCommandOptions, deps: CliDeps = {}): Promise<ExitCode> {
  const cwd = deps.cwd ?? process.cwd();
  const env = deps.env ?? process.env;
  const io = deps.io ?? defaultCliIo;

  if (!options.runId || options.runId.trim().length === 0) {
    io.stderr('Missing required option: --run-id <id>');
    return EXIT_USAGE;
  }

  // Per PR #2 C24: detached resume requires `session.resumed` event before it can safely wait
  // without racing an earlier `session.started`. Reject explicitly rather than silently running foreground.
  if (options.detach) {
    const msg =
      '[NOT_IMPLEMENTED] `nightguard resume --detach` is not yet supported (pending C24 session.resumed event); run `nightguard resume` in the foreground.';
    if (options.json) {
      io.stdout(JSON.stringify({ ok: false, code: 'NOT_IMPLEMENTED', message: msg }));
    } else {
      io.stderr(msg);
    }
    return EXIT_USAGE;
  }

  const runId = options.runId.trim();
  const runsDir = resolveRunsDir(cwd, options.runsDir, env['NIGHTGUARD_RUNS_DIR']);
  const locksDir = resolve(cwd, '.nightguard', 'locks');

  const stateRes = loadValidatedRunState(runsDir, runId);
  if (!stateRes.ok) {
    if (options.json) {
      io.stdout(JSON.stringify({ ok: false, error: stateRes.error }));
    } else {
      io.stderr(`[${stateRes.error.code}] ${stateRes.error.message}`);
    }
    return stateRes.error.code === 'RUN_NOT_FOUND' ? EXIT_NOT_FOUND : EXIT_STATE_CORRUPT;
  }

  const repositoryId = stateRes.value.session.repositoryId;

  // Read-only --dry-run path: check lock & print RecoveryRecord without mutating state
  if (options.dryRun) {
    const lockChecker = new SessionManager({
      store: {
        createRun: async () => stateRes.value,
        load: async () => stateRes,
        update: async () => stateRes.value,
        listRuns: async () => [],
      },
      bus: {
        emit: async (e) => ({ ...e, eventId: ulid(), seq: 0, ts: new Date().toISOString() }),
        subscribe: () => () => undefined,
      },
      locksDir,
    });
    const acquired = await lockChecker.lockForResume(repositoryId, runId);
    if (!acquired.ok) {
      if (options.json) {
        io.stdout(JSON.stringify({ ok: false, error: acquired.error }));
      } else {
        io.stderr(`[${acquired.error.code}] ${acquired.error.message}`);
      }
      return EXIT_RUN_LOCKED;
    }

    try {
      const planRes = deps.recoveryService
        ? await deps.recoveryService.plan(runId)
        : buildReadOnlyRecoveryPlan(runsDir, stateRes.value);

      if (!planRes.ok) {
        if (options.json) {
          io.stdout(JSON.stringify({ ok: false, error: planRes.error }));
        } else {
          io.stderr(`[${planRes.error.code}] ${planRes.error.message}`);
        }
        return normalizeExitCode(exitCodeFor(planRes.error));
      }

      printRecoverySummary(io, planRes.value, { json: options.json, dryRun: true });
      return planRes.value.outcome === 'failed' ? EXIT_STATE_CORRUPT : EXIT_OK;
    } finally {
      await lockChecker.release(repositoryId, runId);
    }
  }

  // Real resume path (non-dry-run): MUST invoke resumeSession (single entry point owning lock, plan, apply, resume)
  if (!deps.resumeSession && !deps.runServices) {
    const msg =
      '[NOT_IMPLEMENTED] Real `nightguard resume` requires composed runtime services (RecoveryService + WorkflowEngine via resumeSession). Use --dry-run to inspect the recovery plan.';
    if (options.json) {
      io.stdout(JSON.stringify({ ok: false, code: 'NOT_IMPLEMENTED', message: msg }));
    } else {
      io.stderr(msg);
    }
    return EXIT_USAGE;
  }

  const loader = new ConfigLoader();
  const cfgRes = loader.load({
    cwd,
    env,
    cli: { configPath: options.configPath, runsDir: options.runsDir },
    allowMissingDefault: true,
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

  const resumeFn = deps.resumeSession ?? defaultResumeSession;
  const store = deps.store ?? deps.runServices?.store;
  if (!store) {
    io.stderr('[CONFIG_INVALID] StateStore is required to execute resumeSession.');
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

  const outcome = await resumeFn({
    runId,
    repositoryId,
    store,
    bus,
    locksDir,
    runsDir,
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
        repositoryPath: resolve(cwd, config.repository.path),
        exclude: [...config.repository.exclude],
      },
    },
    onPlanned: (record) => {
      printRecoverySummary(io, record, { json: options.json, dryRun: false });
    },
  });

  if (outcome.exitCode !== 0 && outcome.error) {
    if (options.json) {
      io.stdout(JSON.stringify({ ok: false, runId, error: outcome.error }));
    } else {
      io.stderr(`[${outcome.error.code}] ${outcome.error.message}`);
    }
  }

  return normalizeExitCode(outcome.exitCode);
}
