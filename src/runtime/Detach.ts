/**
 * Detach — F74 Background Processing (doc 01 §4.8).
 * The parent spawns `node <cli> run --internal-child --run-id <id> …` detached, with stdout/stderr to the
 * run's log file, records pid.json, unrefs the child and waits up to 30 s for `session.started` (or
 * `session.failed_to_start`) in the run's events before printing the runId and exiting 0.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, openSync, closeSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Result, RunId } from '../contracts/common.js';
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
  pollMs?: number;
}

export async function spawnDetached(
  opts: DetachOptions,
  store: Pick<StateStore, 'readEvents' | 'writeArtifact'>,
): Promise<Result<{ pid: number }>> {
  mkdirSync(dirname(opts.logPath), { recursive: true });
  const fd = openSync(opts.logPath, 'a');
  let exited: number | null = null;
  let child;
  try {
    child = spawn(process.execPath, [opts.entry, ...opts.args, '--internal-child', '--run-id', opts.runId], {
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
  await store.writeArtifact(opts.runId, 'pid.json', { pid, startedAt: new Date().toISOString() });

  const deadline = Date.now() + (opts.waitMs ?? 30_000);
  while (Date.now() < deadline) {
    for await (const e of store.readEvents(opts.runId)) {
      if (e.type === 'session.started') return ok({ pid });
      if (e.type === 'session.failed_to_start') {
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
          `detached child exited with code ${exited} before session.started`,
          C,
          'wait',
          { runId: opts.runId },
        ),
      );
    }
    await new Promise((r) => setTimeout(r, opts.pollMs ?? 250));
  }
  return fail(
    makeError('COMMAND_TIMEOUT', `no session.started within ${(opts.waitMs ?? 30_000) / 1000}s`, C, 'wait', {
      runId: opts.runId,
    }),
  );
}
