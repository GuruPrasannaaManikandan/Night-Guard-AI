/**
 * F75: what another process does between two steps of taking a stale lock, replayed at exactly that moment.
 * lock.int.test.ts races real processes, but hits these windows only now and then.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import type * as FsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Step = 'readFile' | 'stat' | 'rm' | 'rmdir';
const { before } = vi.hoisted(() => ({
  before: { hook: undefined as ((step: Step, path: string) => void) | undefined },
}));
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof FsPromises>();
  const hooked =
    <A extends unknown[], R>(step: Step, fn: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      before.hook?.(step, String(args[0]));
      return fn(...args);
    };
  return {
    ...fs,
    readFile: hooked('readFile', fs.readFile as (...a: unknown[]) => Promise<unknown>),
    stat: hooked('stat', fs.stat as (...a: unknown[]) => Promise<unknown>),
    rm: hooked('rm', fs.rm),
    rmdir: hooked('rmdir', fs.rmdir),
  };
});
const { SessionManager } = await import('../../src/runtime/SessionManager.js');

const REPO = 'aaaaaaaaaaaa';
const DEAD = 1;
const lockOf = (pid: number, runId: string) => JSON.stringify({ pid, runId, createdAt: '' });

let dir: string;
let lock: string;
beforeEach(() => {
  before.hook = undefined;
  dir = mkdtempSync(join(tmpdir(), 'ng-lock-race-'));
  lock = join(dir, `${REPO}.lock`);
  writeFileSync(lock, lockOf(DEAD, 'ng-dead'));
});

const create = () =>
  new SessionManager({
    store: { createRun: async (s: unknown) => ({ session: s }) } as never,
    bus: { emit: async (e: unknown) => e, subscribe: () => () => undefined } as never,
    locksDir: dir,
    pidAlive: (pid) => pid !== DEAD,
  }).create({ repositoryId: REPO, baseSha: 'a', options: {} as never, configHash: 'h' });

describe('F75 taking a stale lock while other processes do the same', () => {
  it('never deletes the lock of a process that was faster', async () => {
    let reads = 0;
    let deletedLive = false;
    before.hook = (step, path) => {
      if (path !== lock) return;
      // Another process has removed the stale lock by the time this one holds the break guard…
      if (step === 'readFile' && ++reads === 2) rmSync(lock);
      // …and a third one takes the free lock just before this one would delete "the stale lock".
      if (step === 'rm' && !existsSync(lock)) {
        writeFileSync(lock, lockOf(process.pid, 'ng-other'));
        deletedLive = true;
      }
    };
    const r = await create();
    expect(deletedLive).toBe(false);
    expect(r.ok).toBe(true); // nobody holds it: this process may have it
  });

  it('never removes a break guard that it has not seen to be old', async () => {
    const guard = `${lock}.break`;
    mkdirSync(guard);
    let removedGuard = false;
    before.hook = (step, path) => {
      if (path !== guard) return;
      if (step === 'stat') rmSync(guard, { recursive: true, force: true }); // its owner is done
      if (step === 'rmdir' && !existsSync(guard) && !removedGuard) removedGuard = true;
    };
    await create();
    expect(removedGuard).toBe(false);
  });

  it('is not refused because of its own new lock when that cannot be read for a moment', async () => {
    let busy = false;
    before.hook = (step, path) => {
      if (step !== 'readFile' || path !== lock || busy) return;
      if ((JSON.parse(readFileSync(lock, 'utf8')) as { pid: number }).pid !== process.pid) return;
      busy = true; // the first look at the lock this process has just created
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    };
    const r = await create();
    expect(busy).toBe(true);
    expect(r.ok).toBe(true);
    expect(r.ok && (JSON.parse(readFileSync(lock, 'utf8')) as { runId: string }).runId).toBe(
      r.ok && r.value.runId,
    );
  });

  it('a lock that cannot be read for a moment is held, however old it is', async () => {
    writeFileSync(lock, lockOf(process.pid, 'ng-live'));
    const hoursAgo = new Date(Date.now() - 6 * 3_600_000);
    utimesSync(lock, hoursAgo, hoursAgo);
    before.hook = (step, path) => {
      if (step === 'readFile' && path === lock) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    };
    const r = await create();
    expect(!r.ok && r.error.code).toBe('RUN_LOCKED');
    expect(JSON.parse(readFileSync(lock, 'utf8'))).toMatchObject({ runId: 'ng-live' });
  });
});
