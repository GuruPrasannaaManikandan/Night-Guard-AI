import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { isRunId } from '../../src/contracts/ids.js';
import { HARD_CAPS } from '../../src/contracts/config.js';
import { Heartbeat, StatusProvider } from '../../src/runtime/Heartbeat.js';
import type { HeartbeatRecord } from '../../src/runtime/Heartbeat.js';
import { DEFAULT_LIMITS, resolveLimits } from '../../src/runtime/limits.js';
import {
  CRON_NOT_IMPLEMENTED,
  Scheduler,
  cronNotImplemented,
  parseStartAt,
} from '../../src/runtime/Scheduler.js';
import { SessionManager } from '../../src/runtime/SessionManager.js';
import { ShutdownController, stopFilePath, writeStopFile } from '../../src/runtime/ShutdownController.js';
import { DefaultEventBus } from '../../src/orchestration/EventBus.js';
import { makeError } from '../../src/core/errors.js';
import { MemoryStateStore } from '../fakes/MemoryStateStore.js';
import { REDACTOR, RUN_ID, harness, session, task } from '../fakes/fixtures.js';

const options = session().options;
const tmp = () => mkdtempSync(join(tmpdir(), 'ng-rt-'));

function manager(
  store = new MemoryStateStore(),
  locksDir = tmp(),
  pidAlive: (p: number) => boolean = () => true,
) {
  const bus = new DefaultEventBus({ store, redactor: REDACTOR });
  return { store, bus, sm: new SessionManager({ store, bus, locksDir, pidAlive }) };
}

describe('F75 Session Management', () => {
  it('creates a session with a §6.1 runId, lock and session.started', async () => {
    const { sm, store } = manager();
    const r = await sm.create({
      repositoryId: 'abcdef123456',
      baseSha: 'b'.repeat(40),
      options,
      configHash: 'c',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(isRunId(r.value.runId)).toBe(true);
    expect((await sm.readLock('abcdef123456'))?.runId).toBe(r.value.runId);
    expect(store.eventsOf('session.started')).toHaveLength(1);
    expect((await sm.get(r.value.runId)).ok).toBe(true);
  });

  it('second concurrent run for the same repository ⇒ RUN_LOCKED; other repositories are independent', async () => {
    const { sm } = manager();
    await sm.create({ repositoryId: 'aaaaaaaaaaaa', baseSha: 'b', options, configHash: 'c' });
    const second = await sm.create({ repositoryId: 'aaaaaaaaaaaa', baseSha: 'b', options, configHash: 'c' });
    expect(!second.ok && second.error.code).toBe('RUN_LOCKED');
    const other = await sm.create({ repositoryId: 'bbbbbbbbbbbb', baseSha: 'b', options, configHash: 'c' });
    expect(other.ok).toBe(true);
    expect((await sm.list()).length).toBe(2);
  });

  it('a stale lock (dead pid) is replaced; release only removes the owner’s lock', async () => {
    const locks = tmp();
    writeFileSync(
      join(locks, 'cccccccccccc.lock'),
      JSON.stringify({ pid: 999999, runId: 'ng-20260101-000000-aaaaaa', createdAt: '' }),
    );
    const { sm } = manager(new MemoryStateStore(), locks, () => false);
    const r = await sm.create({ repositoryId: 'cccccccccccc', baseSha: 'b', options, configHash: 'c' });
    expect(r.ok).toBe(true);
    await sm.release('cccccccccccc', 'ng-20260101-000000-ffffff');
    expect(await sm.readLock('cccccccccccc')).not.toBeNull();
    if (r.ok) await sm.release('cccccccccccc', r.value.runId);
    expect(await sm.readLock('cccccccccccc')).toBeNull();
  });

  it('unknown id ⇒ RUN_NOT_FOUND; failToStart marks failed_to_start and releases the lock', async () => {
    const { sm, store } = manager();
    const missing = await sm.get('ng-20260101-000000-000000');
    expect(!missing.ok && missing.error.code).toBe('RUN_NOT_FOUND');
    const r = await sm.create({ repositoryId: 'dddddddddddd', baseSha: 'b', options, configHash: 'c' });
    if (!r.ok) throw new Error('create');
    await sm.failToStart(r.value, makeError('OMEGA_INIT_FAILED', 'x', 'c', 'o'));
    expect(store.states.get(r.value.runId)?.session.state).toBe('failed_to_start');
    expect(await sm.readLock('dddddddddddd')).toBeNull();
    expect(store.eventsOf('session.failed_to_start')).toHaveLength(1);
  });
});

describe('F73 Scheduled Execution', () => {
  const now = new Date('2026-12-22T00:00:00.000Z');
  it('accepts a future ISO time with zone; rejects past, malformed and zone-less times with CONFIG_INVALID', () => {
    expect(parseStartAt('2026-12-22T01:30:00Z', now).ok).toBe(true);
    expect(parseStartAt('2026-12-22T09:30:00+05:30', now).ok).toBe(true);
    for (const bad of [
      '2026-12-22T01:30:00+05:30',
      '2026-12-21T23:00:00Z',
      'tomorrow',
      '2026-12-22T01:30:00',
      '2026-13-40T99:00:00Z',
    ]) {
      const r = parseStartAt(bad, now);
      expect(!r.ok && r.error.code).toBe('CONFIG_INVALID');
    }
  });

  it('waits until the start time (±50 ms) after emitting session.scheduled', async () => {
    const { store, bus } = await harness();
    const at = new Date(Date.now() + 300);
    const t0 = Date.now();
    await new Scheduler({ bus }).waitUntil(RUN_ID, at);
    expect(Math.abs(Date.now() - at.getTime())).toBeLessThan(50 + 20);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(280);
    expect(store.eventsOf('session.scheduled')[0]?.data.startAt).toBe(at.toISOString());
  });

  it('waiting is abortable; cron is reported as not implemented (P2, exit 2)', async () => {
    const { bus } = await harness();
    const ac = new AbortController();
    const p = new Scheduler({ bus }).waitUntil(RUN_ID, new Date(Date.now() + 60_000), ac.signal);
    setTimeout(() => ac.abort(new Error('stop')), 50);
    await expect(p).rejects.toThrow('stop');
    expect(CRON_NOT_IMPLEMENTED.exitCode).toBe(2);
    expect(cronNotImplemented().code).toBe('NOT_IMPLEMENTED');
  });
});

describe('F76 Execution Monitoring', () => {
  it('heartbeat writes active tasks and counts; status counts equal state.json counts', async () => {
    const running = task('R', { state: 'running' });
    const { store } = await harness([running, task('Q'), task('X', { state: 'accepted' })]);
    let touched = 0;
    const hb = new Heartbeat({ runId: RUN_ID, store, intervalMs: 20, onBeat: async () => void touched++ });
    hb.start();
    await new Promise((r) => setTimeout(r, 70));
    await hb.stop();
    const rec = store.artifacts.get(`runs/${RUN_ID}/heartbeat.json`) as HeartbeatRecord;
    expect(rec.activeTaskIds).toEqual([running.taskId]);
    expect(rec.counts).toMatchObject({ running: 1, queued: 1, accepted: 1 });
    expect(touched).toBeGreaterThanOrEqual(2);

    await store.update(RUN_ID, (s) => void (s.session.state = 'running'));
    const provider = new StatusProvider({ store, readHeartbeat: async () => rec });
    const st = await provider.status(RUN_ID);
    expect(st.ok).toBe(true);
    if (!st.ok) return;
    expect(st.value.counts).toEqual(rec.counts);
    expect(st.value.activeTaskIds).toEqual([running.taskId]);
    expect(st.value.stale).toBe(false);
  });

  it('heartbeat older than 60 s ⇒ stale: true; unknown run ⇒ RUN_NOT_FOUND', async () => {
    const { store } = await harness();
    await store.update(RUN_ID, (s) => void (s.session.state = 'running'));
    const old = {
      runId: RUN_ID,
      pid: 1,
      ts: new Date(Date.now() - 61_000).toISOString(),
      activeTaskIds: [],
      counts: {},
    } as unknown as HeartbeatRecord;
    const provider = new StatusProvider({ store, readHeartbeat: async () => old });
    const st = await provider.status(RUN_ID);
    expect(st.ok && st.value.stale).toBe(true);
    const missing = await provider.status('ng-20260101-000000-000000');
    expect(!missing.ok && missing.error.code).toBe('RUN_NOT_FOUND');
    const none = await new StatusProvider({ store, readHeartbeat: async () => null }).status(RUN_ID);
    expect(none.ok && none.value.stale).toBe(true);
  });
});

describe('F77 ShutdownController', () => {
  function controller(runsDir = tmp()) {
    const store = new MemoryStateStore();
    const bus = new DefaultEventBus({ store, redactor: REDACTOR });
    const proc = new EventEmitter();
    const stops: string[] = [];
    const exits: number[] = [];
    const ctl = new ShutdownController({
      runId: RUN_ID,
      bus,
      engine: { requestStop: async (r: string) => void stops.push(r) },
      stopFile: stopFilePath(runsDir, RUN_ID),
      pollMs: 20,
      onStopped: (c) => exits.push(c),
      forceExit: (c) => exits.push(c),
      proc: proc as unknown as NodeJS.Process,
    });
    ctl.install();
    return { ctl, proc, stops, exits, store, runsDir };
  }

  it('SIGTERM ⇒ shutdown_requested, engine.requestStop, exit 0; a second signal forces 130', async () => {
    const c = controller();
    c.proc.emit('SIGTERM');
    await new Promise((r) => setTimeout(r, 20));
    expect(c.store.eventsOf('session.shutdown_requested')[0]?.data.signal).toBe('SIGTERM');
    expect(c.stops).toEqual(['SIGTERM']);
    expect(c.exits).toEqual([0]);
    c.proc.emit('SIGINT');
    expect(c.exits).toEqual([0, 130]);
    c.ctl.dispose();
  });

  it('the STOP file written by `nightguard stop` triggers the same sequence (Windows-safe)', async () => {
    const c = controller();
    await writeStopFile(c.runsDir, RUN_ID);
    await new Promise((r) => setTimeout(r, 100));
    expect(c.stops).toEqual(['stop_requested']);
    expect(c.store.eventsOf('session.shutdown_requested')[0]?.data.signal).toBe('STOP_FILE');
    c.ctl.dispose();
  });
});

describe('F78 limits', () => {
  it('defaults match doc 01 and hard caps are re-asserted', () => {
    expect(resolveLimits()).toEqual(DEFAULT_LIMITS);
    const l = resolveLimits({
      limits: {
        maxConcurrentTasks: 50,
        maxTasksPerRun: 1e6,
        maxAttempts: 99,
        maxDurationMinutes: 99999,
        rediscoverEveryMinutes: 60,
        stopWhenIdle: false,
      },
      tirion: { timeoutSec: 99999 } as never,
    });
    expect(l).toMatchObject({
      maxConcurrentTasks: HARD_CAPS.maxConcurrentTasks,
      maxTasksPerRun: HARD_CAPS.maxTasksPerRun,
      maxAttempts: HARD_CAPS.maxAttempts,
      maxDurationMinutes: HARD_CAPS.maxDurationMinutes,
      tirionTimeoutSec: HARD_CAPS.tirionTimeoutSec,
      maxHandoffs: 1,
    });
    // C25: five commands, two scans and the second scan of F14 with a quality gate poll each
    const verification = { commandTimeoutSec: 100, qualityGateTimeoutSec: 200 } as never;
    expect(resolveLimits({ verification }).verificationTimeoutSec).toBe(5 * 100 + 3 * 900 + 2 * 200);
    expect(resolveLimits(undefined, { maxTasks: 3, maxDurationMinutes: 30 })).toMatchObject({
      maxTasksPerRun: 3,
      maxDurationMinutes: 30,
    });
  });
});
