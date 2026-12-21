import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  err,
  makeError,
  ok,
  type Checkpoint,
  type RecoveryRecord,
  type Result,
  type RunState,
  type TaskId,
} from '../../contracts/index.js';
import { defaultCliIo, type CliDeps } from '../deps.js';
import {
  EXIT_FAILED,
  EXIT_NOT_FOUND,
  EXIT_OK,
  EXIT_RUN_LOCKED,
  EXIT_STATE_CORRUPT,
  EXIT_USAGE,
  type ExitCode,
} from '../exitCodes.js';
import { loadValidatedRunState, resolveRunsDir } from '../runLocator.js';

export interface ResumeCommandOptions {
  runId?: string;
  dryRun?: boolean;
  detach?: boolean;
  json?: boolean;
  runsDir?: string;
  configPath?: string;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

export function checkActiveLock(cwd: string, repositoryId: string): { locked: boolean; pid?: number; runId?: string } {
  const lockPath = resolve(cwd, '.nightguard', 'locks', `${repositoryId}.lock`);
  if (!existsSync(lockPath)) return { locked: false };
  try {
    const data = JSON.parse(readFileSync(lockPath, 'utf8')) as { pid?: number; runId?: string };
    if (typeof data.pid === 'number' && isProcessAlive(data.pid)) {
      return { locked: true, pid: data.pid, runId: data.runId };
    }
  } catch {
    return { locked: false };
  }
  return { locked: false };
}

function buildFallbackRecoveryPlan(runsDir: string, state: RunState): Result<RecoveryRecord> {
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
            return err(
              makeError({
                code: 'RECOVERY_UNSAFE',
                category: 'state',
                message: `Checkpoint #${ck.seq} state snapshot hash mismatch (expected ${ck.stateSha256}, actual ${digest}). Refusing unsafe recovery.`,
                component: 'cli/resume',
                operation: 'plan',
                retryable: false,
                runId,
              }),
            );
          }
        }
      } catch (e) {
        return err(
          makeError({
            code: 'RECOVERY_UNSAFE',
            category: 'state',
            message: `Corrupt checkpoint file ${latestFile}: ${e instanceof Error ? e.message : String(e)}`,
            component: 'cli/resume',
            operation: 'plan',
            retryable: false,
            runId,
          }),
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

export async function runResumeCommand(
  options: ResumeCommandOptions,
  deps: CliDeps = {},
): Promise<ExitCode> {
  const cwd = deps.cwd ?? process.cwd();
  const env = deps.env ?? process.env;
  const io = deps.io ?? defaultCliIo;

  if (!options.runId || options.runId.trim().length === 0) {
    io.stderr('Missing required option: --run-id <id>');
    return EXIT_USAGE;
  }

  const runId = options.runId.trim();
  const runsDir = resolveRunsDir(cwd, options.runsDir, env['NIGHTGUARD_RUNS_DIR']);
  const stateRes = loadValidatedRunState(runsDir, runId);
  if (!stateRes.ok) {
    if (options.json) {
      io.stdout(JSON.stringify({ ok: false, error: stateRes.error }));
    } else {
      io.stderr(`[${stateRes.error.code}] ${stateRes.error.message}`);
    }
    return stateRes.error.code === 'RUN_NOT_FOUND' ? EXIT_NOT_FOUND : EXIT_STATE_CORRUPT;
  }

  const lockStatus = checkActiveLock(cwd, stateRes.value.session.repositoryId);
  if (lockStatus.locked) {
    const msg = `[RUN_LOCKED] Another NightGuard run (${lockStatus.runId ?? 'unknown'}, pid ${lockStatus.pid}) holds the lock for repository ${stateRes.value.session.repositoryId}.`;
    if (options.json) {
      io.stdout(JSON.stringify({ ok: false, code: 'RUN_LOCKED', message: msg }));
    } else {
      io.stderr(msg);
    }
    return EXIT_RUN_LOCKED;
  }

  const planRes = deps.recoveryService
    ? await deps.recoveryService.plan(runId)
    : buildFallbackRecoveryPlan(runsDir, stateRes.value);

  if (!planRes.ok) {
    if (options.json) {
      io.stdout(JSON.stringify({ ok: false, error: planRes.error }));
    } else {
      io.stderr(`[${planRes.error.code}] ${planRes.error.message}`);
    }
    if (planRes.error.code === 'RUN_NOT_FOUND') return EXIT_NOT_FOUND;
    if (planRes.error.code === 'RUN_LOCKED') return EXIT_RUN_LOCKED;
    if (
      planRes.error.code === 'STATE_CORRUPT' ||
      planRes.error.code === 'STATE_INCOMPATIBLE' ||
      planRes.error.code === 'RECOVERY_UNSAFE'
    ) {
      return EXIT_STATE_CORRUPT;
    }
    return EXIT_FAILED;
  }

  const record = planRes.value;

  if (options.json) {
    io.stdout(JSON.stringify({ ok: record.outcome !== 'failed', dryRun: Boolean(options.dryRun), recovery: record }, null, 2));
  } else {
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

  if (record.outcome === 'failed') {
    return EXIT_STATE_CORRUPT;
  }

  if (options.dryRun) {
    return EXIT_OK;
  }

  if (deps.recoveryService) {
    await deps.recoveryService.apply(record);
  }

  if (deps.workflowEngine) {
    await deps.workflowEngine.resume(runId, record);
  }

  return EXIT_OK;
}
