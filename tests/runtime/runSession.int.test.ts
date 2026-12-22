/**
 * runSession across real processes (F72, F74, F76, F77). The run is a separate Node process
 * (tests/fixtures/runChild.ts, TypeScript source via --experimental-transform-types) with the real Omega
 * runtime (scripted model), fake services and FileMirrorStore (test-only: state visible as files).
 * This test process plays the second shell: it reads status and heartbeat from the files only.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { RunId } from '../../src/contracts/common.js';
import { spawnDetached } from '../../src/runtime/Detach.js';
import { StatusProvider, fileHeartbeatReader } from '../../src/runtime/Heartbeat.js';
import { isPidAlive } from '../../src/runtime/SessionManager.js';
import { writeStopFile } from '../../src/runtime/ShutdownController.js';
import { FileMirrorStore } from '../fakes/FileMirrorStore.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CHILD = fileURLToPath(new URL('../fixtures/runChild.ts', import.meta.url));
const NODE_OPTIONS = `--experimental-transform-types --no-warnings --import ${
  pathToFileURL(fileURLToPath(new URL('../fixtures/register-ts.mjs', import.meta.url))).href
}`;
const LONG_TIRION = 'setTimeout(()=>{},20000)';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(
  f: () => Promise<T | null | undefined> | T | null | undefined,
  ms = 20_000,
): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error('condition not reached in time');
    await sleep(50);
  }
}

function env(cfg: object): NodeJS.ProcessEnv {
  return { ...process.env, NODE_OPTIONS, NG_CHILD: JSON.stringify(cfg) };
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'ng-int-'));
  const runsDir = join(root, 'runs');
  const reader = new FileMirrorStore(runsDir); // reads files only (this process never writes run state)
  const status = (staleAfterMs?: number) =>
    new StatusProvider({
      store: { load: (id) => reader.loadFromDisk(id) },
      readHeartbeat: fileHeartbeatReader(runsDir),
      ...(staleAfterMs ? { staleAfterMs } : {}),
    });
  return { root, runsDir, reader, status };
}

/** Foreground child: stdin closed ('ignore'), as under `--unattended` with stdin = /dev/null. */
function foreground(root: string, cfg: object) {
  const p = spawn(process.execPath, [CHILD, root], {
    cwd: ROOT,
    env: env(cfg),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let err = '';
  p.stderr.on('data', (d: Buffer) => (err += d.toString()));
  const exited = new Promise<number | null>((res) => p.on('exit', (code) => res(code)));
  return { p, exited, stderr: () => err };
}

async function runIdIn(runsDir: string): Promise<RunId> {
  const { readdirSync } = await import('node:fs');
  return until(() => {
    try {
      return readdirSync(runsDir, { withFileTypes: true }).find((d) => d.isDirectory())?.name as RunId;
    } catch {
      return null; // the child has not created the runs directory yet
    }
  });
}

describe('F72/F74/F76: detached unattended run observed from a second process', () => {
  it('detach: parent sees session.started and pid.json; status from files matches state.json while running; completes', async () => {
    const s = setup();
    const runId = 'ng-20261222-010000-a1b2c3' as RunId;
    const started = await spawnDetached(
      {
        runId,
        entry: CHILD,
        args: [s.root],
        logPath: join(s.runsDir, runId, 'night-shift.log'),
        cwd: ROOT,
        env: env({ tirionScript: 'setTimeout(()=>{},5000)' }), // long enough to observe under load
        waitMs: 30_000,
      },
      s.reader,
    );
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const pidFile = JSON.parse(readFileSync(join(s.runsDir, runId, 'pid.json'), 'utf8')) as { pid: number };
    expect(pidFile.pid).toBe(started.value.pid);

    // second process: progress while the repair runs
    const live = await until(async () => {
      const r = await s.status().status(runId);
      return r.ok && r.value.state === 'running' && r.value.heartbeatAt && r.value.activeTaskIds.length
        ? r.value
        : null;
    }, 60_000);
    // F76: displayed counts equal the counts in state.json (same moment: retried until no task moved)
    const consistent = await until(async () => {
      const disk = await s.reader.loadFromDisk(runId);
      const shown = await s.status().status(runId);
      if (!disk.ok || !shown.ok) return null;
      const fromState: Record<string, number> = {};
      for (const t of Object.values(disk.value.tasks)) fromState[t.state] = (fromState[t.state] ?? 0) + 1;
      const nonZero = Object.fromEntries(
        Object.entries(shown.value.counts)
          .filter(([, v]) => v > 0)
          .sort(),
      );
      return JSON.stringify(nonZero) === JSON.stringify(Object.fromEntries(Object.entries(fromState).sort()))
        ? { nonZero, fromState }
        : null;
    });
    expect(Object.values(consistent.nonZero).reduce((a, b) => a + b, 0)).toBe(1);
    expect(live.stale).toBe(false);
    const hb = await fileHeartbeatReader(s.runsDir)(runId);
    expect(hb?.pid).toBe(started.value.pid); // the heartbeat comes from the detached child

    const outcome = await until(() => {
      try {
        return JSON.parse(readFileSync(join(s.runsDir, runId, 'outcome.json'), 'utf8')) as {
          state: string;
          exitCode: number;
          pid: number;
        };
      } catch {
        return null;
      }
    }, 60_000);
    expect(outcome).toMatchObject({ state: 'completed', exitCode: 0, pid: started.value.pid });
    const final = await s.status().status(runId);
    expect(final.ok && final.value.state).toBe('completed');
    expect(final.ok && final.value.counts.accepted).toBe(1);
    await until(() => !isPidAlive(started.value.pid)); // no orphan: the child exits on its own
  }, 90_000);

  it('a detached child that fails before session.started is reported by the parent', async () => {
    const s = setup();
    const runId = 'ng-20261222-010000-d0d0d0' as RunId;
    const r = await spawnDetached(
      {
        runId,
        entry: CHILD,
        args: [s.root],
        logPath: join(s.runsDir, runId, 'night-shift.log'),
        cwd: ROOT,
        env: { ...env({}), NODE_OPTIONS: '--no-such-node-flag' }, // child cannot even start node
        waitMs: 15_000,
      },
      s.reader,
    );
    expect(r.ok).toBe(false);
  }, 30_000);
});

describe('F77/F76: shutdown and liveness across processes', () => {
  it('STOP file (nightguard stop from another shell) ⇒ child stops: task interrupted, state loadable, exit 0', async () => {
    const s = setup();
    const c = foreground(s.root, { tirionScript: LONG_TIRION });
    const runId = await runIdIn(s.runsDir);
    await until(async () => {
      for await (const e of s.reader.readEvents(runId)) if (e.type === 'task.started') return true;
      return null;
    });
    await writeStopFile(s.runsDir, runId);
    expect(await c.exited).toBe(0);
    const st = await s.reader.loadFromDisk(runId);
    expect(st.ok).toBe(true);
    if (!st.ok) return;
    expect(st.value.session.state).toBe('stopped');
    expect(Object.values(st.value.tasks)[0]?.state).toBe('interrupted');
  }, 60_000);

  it.skipIf(process.platform === 'win32')(
    'real SIGTERM ⇒ graceful stop (exit 0, task interrupted); a second SIGTERM forces exit 130',
    async () => {
      const s = setup();
      const c = foreground(s.root, { tirionScript: LONG_TIRION });
      const runId = await runIdIn(s.runsDir);
      await until(async () => {
        for await (const e of s.reader.readEvents(runId)) if (e.type === 'task.started') return true;
        return null;
      });
      c.p.kill('SIGTERM');
      expect(await c.exited).toBe(0);
      const st = await s.reader.loadFromDisk(runId);
      expect(st.ok && st.value.session.state).toBe('stopped');
      expect(st.ok && Object.values(st.value.tasks)[0]?.state).toBe('interrupted');

      const s2 = setup();
      const c2 = foreground(s2.root, { tirionScript: LONG_TIRION });
      const run2 = await runIdIn(s2.runsDir);
      await until(async () => {
        for await (const e of s2.reader.readEvents(run2)) if (e.type === 'task.started') return true;
        return null;
      });
      c2.p.kill('SIGTERM');
      await sleep(30);
      c2.p.kill('SIGTERM');
      expect(await c2.exited).toBe(130);
      expect((await s2.reader.loadFromDisk(run2)).ok).toBe(true); // state still loadable
    },
    90_000,
  );

  it('a run killed without warning: heartbeat goes stale (stale: true), state stays loadable', async () => {
    const s = setup();
    const c = foreground(s.root, { tirionScript: LONG_TIRION, heartbeatMs: 100 });
    const runId = await runIdIn(s.runsDir);
    await until(async () => {
      if (c.p.exitCode !== null) throw new Error(`the run ended early (exit ${c.p.exitCode}): ${c.stderr()}`);
      const r = await s.status(400).status(runId);
      return r.ok && r.value.heartbeatAt && r.value.state === 'running' ? r : null;
    });
    expect(((await s.status(400).status(runId)) as { ok: true; value: { stale: boolean } }).value.stale).toBe(
      false,
    );
    c.p.kill('SIGKILL'); // no handler runs (TerminateProcess on Windows)
    await c.exited;
    await sleep(700);
    const r = await s.status(400).status(runId);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.stale).toBe(true);
    expect(r.value.state).toBe('running'); // what the file says; `stale` tells the reader not to trust it
  }, 60_000);
});
