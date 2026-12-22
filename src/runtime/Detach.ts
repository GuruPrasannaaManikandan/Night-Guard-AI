/**
 * Detach — F74 Background Processing (doc 01 §4.8).
 * The parent spawns `node <cli> run --internal-child --run-id <id> …` detached, with stdout/stderr to the
 * run's log file, unrefs the child and waits until the run's events say that it works or that it failed.
 * Only events after `afterSeq` count: a resumed run's log already holds the earlier process's
 * `session.started` (C24). The child writes pid.json itself once it holds the lock.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, openSync, closeSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Result, RunId } from '../contracts/common.js';
import type { EventType } from '../contracts/events.js';
import type { StateStore } from '../contracts/persistence.js';
import { fail, makeError, ok } from '../core/errors.js';

const C = 'runtime/Detach';

export interface DetachOptions {
  runId: RunId;
  entry: string; // dist/cli.js
  args: string[]; // the original run arguments, minus --detach
  logPath: string; // runs/<runId>/night-shift.log
  cwd: string;
  env?: NodeJS.ProcessEnv;
  waitMs?: number; // default 30 s
  /** The last event of the run before the child starts (resume); default 0. */
  afterSeq?: number;
  /** Events that mean the child is working; default `session.started`. */
  startedBy?: readonly EventType[];
  pollMs?: number;
}

export async function spawnDetached(
  opts: DetachOptions,
  store: Pick<StateStore, 'readEvents'>,
): Promise<Result<{ pid: number }>> {
  mkdirSync(dirname(opts.logPath), { recursive: true });
  const fd = openSync(opts.logPath, 'a');
  let exited: number | null = null;
  let child;
  try {
    const args = [...process.execArgv, opts.entry, ...opts.args, '--internal-child', '--run-id', opts.runId];
    child = spawn(process.execPath, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      detached: true,
      stdio: ['ignore', fd, fd],
      windowsHide: true,
    });
  } finally {
    closeSync(fd);
  }
  if (child.pid === undefined)
    return fail(
      makeError('COMMAND_FAILED', 'detached child did not start', C, 'spawn', { runId: opts.runId }),
    );
  child.on('exit', (code) => (exited = code ?? -1));
  child.unref();
  const pid = child.pid;
  const startedBy = opts.startedBy ?? ['session.started'];

  const deadline = Date.now() + (opts.waitMs ?? 30_000);
  while (Date.now() < deadline) {
    for await (const e of store.readEvents(opts.runId, { afterSeq: opts.afterSeq ?? 0 })) {
      if (startedBy.includes(e.type)) return ok({ pid });
      if (e.type === 'session.failed_to_start' || e.type === 'recovery.failed') {
        return fail(
          e.error ??
            makeError('COMMAND_FAILED', 'detached run failed to start', C, 'wait', { runId: opts.runId }),
        );
      }
    }
    if (exited !== null) {
      return fail(
        makeError(
          'COMMAND_FAILED',
          `detached child exited with code ${exited} before it started; see ${opts.logPath}`,
          C,
          'wait',
          { runId: opts.runId, details: { exitCode: exited } },
        ),
      );
    }
    await new Promise((r) => setTimeout(r, opts.pollMs ?? 250));
  }
  return fail(
    makeError(
      'COMMAND_TIMEOUT',
      `no ${startedBy.join(' / ')} within ${(opts.waitMs ?? 30_000) / 1000}s`,
      C,
      'wait',
      {
        runId: opts.runId,
      },
    ),
  );
}
