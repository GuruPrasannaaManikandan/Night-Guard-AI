/**
 * F75 lock across real processes: each competitor is a separate Node process with its own pid,
 * running the TypeScript source (node --experimental-transform-types + tests/fixtures/register-ts.mjs).
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, utimesSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SessionManager } from '../../src/runtime/SessionManager.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CHILD = fileURLToPath(new URL('../fixtures/lockChild.ts', import.meta.url));
const REGISTER = fileURLToPath(new URL('../fixtures/register-ts.mjs', import.meta.url));
const REPO = 'aaaaaaaaaaaa';

interface ChildResult {
  pid: number;
  ok: boolean;
  code?: string;
  runId?: string;
  acquiredAt: number;
  releasedAt?: number;
}

interface Child {
  ready: Promise<void>;
  go(): void;
  /** Ends the process without warning; returns once it is gone. Its `result` is then never read. */
  kill(): Promise<void>;
  pid: number;
  result: Promise<ChildResult>;
}

/** startAt 0: the child reports "ready" and waits for go(); otherwise it starts at that epoch ms. */
function child(locksDir: string, holdMs: number, startAt = 0): Child {
  const p = spawn(
    process.execPath,
    [
      '--experimental-transform-types',
      '--no-warnings',
      '--import',
      pathToFileURL(REGISTER).href,
      CHILD,
      locksDir,
      REPO,
      String(holdMs),
      String(startAt),
    ],
    { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
  );
  let out = '';
  let err = '';
  let onReady: () => void = () => undefined;
  const ready = new Promise<void>((res) => (onReady = res));
  p.stdout.on('data', (d: Buffer) => {
    out += d.toString();
    if (out.includes('ready\n')) onReady();
  });
  p.stderr.on('data', (d: Buffer) => (err += d.toString()));
  const result = new Promise<ChildResult>((resolve, reject) => {
    p.on('error', reject);
    p.on('exit', (code) => {
      const line = out.trim().split('\n').pop();
      if (code !== 0 || !line || line === 'ready')
        return reject(new Error(`child exit ${code}: ${err || out}`));
      resolve(JSON.parse(line) as ChildResult);
    });
  });
  const kill = async () => {
    result.catch(() => undefined);
    const gone = new Promise((r) => p.on('exit', r));
    p.kill('SIGKILL');
    await gone;
  };
  return { ready, go: () => p.stdin.end('go\n'), kill, pid: p.pid as number, result };
}

/** A process that has the lock and keeps it until it is killed. */
async function holder(locksDir: string): Promise<{ kid: Child; runId: string }> {
  const kid = child(locksDir, 60_000);
  await kid.ready;
  kid.go();
  for (const end = Date.now() + 15_000; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) {
    const lock = await manager(locksDir).readLock(REPO);
    if (lock?.pid === kid.pid) return { kid, runId: lock.runId };
  }
  throw new Error('the holder did not get the lock');
}

/** Every child is loaded first, then all are released together, so their acquires really race. */
async function race(locksDir: string, n: number, holdMs: number): Promise<ChildResult[]> {
  const kids = Array.from({ length: n }, () => child(locksDir, holdMs));
  await Promise.all(kids.map((k) => k.ready));
  for (const k of kids) k.go();
  return Promise.all(kids.map((k) => k.result));
}

/** Mutual exclusion whatever the timing: no two holders' intervals overlap. */
function expectNoOverlap(results: ChildResult[]): void {
  const held = results.filter((r) => r.ok).sort((a, b) => a.acquiredAt - b.acquiredAt);
  for (let i = 1; i < held.length; i++) {
    expect(held[i]?.acquiredAt).toBeGreaterThanOrEqual(held[i - 1]?.releasedAt as number);
  }
}

/** A pid that certainly belonged to a process that has exited. */
function deadPid(): Promise<number> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    p.on('exit', () => resolve(p.pid as number));
  });
}

const manager = (locksDir: string) =>
  new SessionManager({
    store: {
      createRun: async (s) => ({ session: s }) as never,
      load: async () => ({ ok: false }) as never,
      update: async () => undefined as never,
      listRuns: async () => [] as never,
    },
    bus: { emit: async (e) => e as never, subscribe: () => () => undefined },
    locksDir,
  });

describe('F75 repository lock across real processes', () => {
  it('8 processes start at once: exactly one holds the lock, the others get RUN_LOCKED', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ng-lock-'));
    const results = await race(dir, 8, 1_500);
    expectNoOverlap(results);
    const winners = results.filter((r) => r.ok);
    expect(winners).toHaveLength(1);
    expect(results.filter((r) => !r.ok).every((r) => r.code === 'RUN_LOCKED')).toBe(true);
    // the winner released its own lock on exit
    expect(existsSync(join(dir, `${REPO}.lock`))).toBe(false);
  }, 30_000);

  it('a stale lock (dead pid) is recovered by exactly one of 8 racing processes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ng-lock-'));
    writeFileSync(
      join(dir, `${REPO}.lock`),
      JSON.stringify({
        pid: await deadPid(),
        runId: 'ng-20260101-000000-dead00',
        createdAt: new Date().toISOString(),
      }),
    );
    const results = await race(dir, 8, 1_500);
    expectNoOverlap(results);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok).every((r) => r.code === 'RUN_LOCKED')).toBe(true);
  }, 30_000);

  it('the holder is killed: its lock stays, and exactly one of 8 racing processes takes it over', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ng-lock-'));
    const { kid, runId } = await holder(dir);
    await kid.kill();
    expect((await manager(dir).readLock(REPO))?.runId).toBe(runId);
    const results = await race(dir, 8, 1_500);
    expectNoOverlap(results);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok).every((r) => r.code === 'RUN_LOCKED')).toBe(true);
    expect(existsSync(join(dir, `${REPO}.lock.break`))).toBe(false);
  }, 45_000);

  it('resume: refused while the process lives, however old its lock is; possible once it was killed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ng-lock-'));
    const { kid, runId } = await holder(dir);
    const hoursAgo = new Date(Date.now() - 6 * 3_600_000);
    utimesSync(join(dir, `${REPO}.lock`), hoursAgo, hoursAgo);
    const early = await manager(dir).lockForResume(REPO, runId);
    expect(!early.ok && early.error.code).toBe('RUN_LOCKED');
    expect((await manager(dir).readLock(REPO))?.pid).toBe(kid.pid);

    await kid.kill();
    expect((await manager(dir).lockForResume(REPO, runId)).ok).toBe(true);
    expect(await manager(dir).readLock(REPO)).toMatchObject({ runId, pid: process.pid });
    await manager(dir).release(REPO, runId);
    expect(existsSync(join(dir, `${REPO}.lock`))).toBe(false);
  }, 45_000);

  it('sequential runs: the next process gets the lock once the holder released it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ng-lock-'));
    const a = await child(dir, 0, 1).result;
    const b = await child(dir, 0, 1).result;
    expect([a.ok, b.ok]).toEqual([true, true]);
    expect(a.runId).not.toBe(b.runId);
  }, 30_000);
});

describe('F75 lock edge cases (single process)', () => {
  it('a live lock is never deleted by another run; a partially written (empty, fresh) lock is not treated as stale', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ng-lock-'));
    const path = join(dir, `${REPO}.lock`);
    writeFileSync(
      path,
      JSON.stringify({ pid: process.pid, runId: 'ng-20260101-000000-live00', createdAt: '' }),
    );
    const r1 = await manager(dir).create({
      repositoryId: REPO,
      baseSha: 'a',
      options: {} as never,
      configHash: 'h',
    });
    expect(!r1.ok && r1.error.code).toBe('RUN_LOCKED');
    expect(JSON.parse(readFileSync(path, 'utf8')).runId).toBe('ng-20260101-000000-live00');

    writeFileSync(path, ''); // another process between create and write (non-link fallback)
    const r2 = await manager(dir).create({
      repositoryId: REPO,
      baseSha: 'a',
      options: {} as never,
      configHash: 'h',
    });
    expect(!r2.ok && r2.error.code).toBe('RUN_LOCKED');
    expect(readFileSync(path, 'utf8')).toBe('');
  });

  it('an unreadable lock older than the grace period is stale and replaced; release checks ownership', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ng-lock-'));
    const path = join(dir, `${REPO}.lock`);
    writeFileSync(path, '{"truncated');
    const old = new Date(Date.now() - 60_000);
    utimesSync(path, old, old);
    const m = manager(dir);
    const r = await m.create({ repositoryId: REPO, baseSha: 'a', options: {} as never, configHash: 'h' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    await m.release(REPO, 'ng-20260101-000000-other0'); // not the owner: kept
    expect((await m.readLock(REPO))?.runId).toBe(r.value.runId);
    await m.release(REPO, r.value.runId);
    expect(existsSync(path)).toBe(false);
  });

  it('a break guard left by a crashed process expires; a fresh one blocks breaking', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ng-lock-'));
    const path = join(dir, `${REPO}.lock`);
    writeFileSync(
      path,
      JSON.stringify({ pid: await deadPid(), runId: 'ng-20260101-000000-dead01', createdAt: '' }),
    );
    const { mkdirSync } = await import('node:fs');
    mkdirSync(`${path}.break`);
    const blocked = await manager(dir).create({
      repositoryId: REPO,
      baseSha: 'a',
      options: {} as never,
      configHash: 'h',
    });
    expect(!blocked.ok && blocked.error.code).toBe('RUN_LOCKED'); // a breaker is (apparently) at work
    const old = new Date(Date.now() - 120_000);
    utimesSync(`${path}.break`, old, old);
    const r = await manager(dir).create({
      repositoryId: REPO,
      baseSha: 'a',
      options: {} as never,
      configHash: 'h',
    });
    expect(r.ok).toBe(true);
  });
});
