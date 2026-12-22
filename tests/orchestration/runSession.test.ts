/**
 * runSession: the runtime entry point (SessionManager → ShutdownController → Scheduler → prepareRun →
 * Heartbeat → WorkflowEngine). Real Omega runtime (scripted model), real subagent supervisor for the
 * fake Tirion, real files for the lock, STOP file and heartbeat; signals come from a fake process emitter
 * (the real-signal test is in runSession.int.test.ts).
 */
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeError } from '../../src/core/errors.js';
import { DefaultEventBus } from '../../src/orchestration/EventBus.js';
import { prepareRun } from '../../src/orchestration/composition.js';
import { exitCodeFor, runSession } from '../../src/orchestration/runSession.js';
import type { RunSessionInput } from '../../src/orchestration/runSession.js';
import { resolveLimits } from '../../src/runtime/limits.js';
import { writeStopFile } from '../../src/runtime/ShutdownController.js';
import { MemoryStateStore } from '../fakes/MemoryStateStore.js';
import { REDACTOR, session as fixtureSession } from '../fakes/fixtures.js';
import { nightguardModel } from '../fakes/omegaModels.js';
import { fakeServices, issue } from '../fakes/services.js';
import type { FakeOptions } from '../fakes/services.js';

const REPO = 'abcdef123456';

function setup(o: FakeOptions & { startAt?: Date; providers?: unknown[]; model?: string } = {}) {
  const store = new MemoryStateStore();
  const bus = new DefaultEventBus({ store, redactor: REDACTOR });
  const services = fakeServices(store, { issues: [issue('A')], ...o });
  const root = mkdtempSync(join(tmpdir(), 'ng-session-'));
  const proc = new EventEmitter() as EventEmitter & Pick<NodeJS.Process, 'on' | 'off'>;
  const exits: number[] = [];
  let prepared = 0;
  const input: RunSessionInput = {
    session: {
      repositoryId: REPO,
      baseSha: 'b'.repeat(40),
      options: fixtureSession().options,
      configHash: 'h',
    },
    store,
    bus,
    locksDir: join(root, 'locks'),
    runsDir: join(root, 'runs'),
    ...(o.startAt ? { startAt: o.startAt } : {}),
    heartbeatIntervalMs: 40,
    stopPollMs: 20,
    proc,
    forceExit: (c) => exits.push(c),
    prepareRun: (i) => {
      prepared++;
      return prepareRun(i);
    },
    prepare: {
      services,
      omega: {
        model: o.model ?? 'scripted',
        storeDir: join(root, 'omega'),
        maxRunDurationMs: 30_000,
        providers: (o.providers ?? [nightguardModel()]) as never,
      },
      limits: resolveLimits({
        limits: {
          maxConcurrentTasks: 1,
          maxTasksPerRun: 5,
          maxAttempts: 2,
          maxDurationMinutes: 30,
          rediscoverEveryMinutes: 60,
          stopWhenIdle: true,
        },
      }),
      tirionSecretEnv: [],
      discoverInputs: { repositoryPath: '/repo', exclude: [] },
    },
  };
  return { store, bus, services, input, proc, exits, root, prepared: () => prepared };
}

const stateOfRun = (store: MemoryStateStore) => [...store.states.values()][0];
const listeners = (proc: EventEmitter) => proc.listenerCount('SIGINT') + proc.listenerCount('SIGTERM');

describe('runSession lifecycle', () => {
  it('success: completed, exit 0, heartbeat written then stopped, handlers removed, lock released', async () => {
    const s = setup();
    const out = await runSession(s.input);
    expect(out).toMatchObject({ state: 'completed', exitCode: 0 });
    const st = stateOfRun(s.store);
    expect(st?.session.state).toBe('completed');
    expect(Object.values(st?.tasks ?? {})[0]?.state).toBe('accepted');
    const beats = [...s.store.artifacts.keys()].filter((k) => k.endsWith('heartbeat.json'));
    expect(beats.length).toBe(1);
    const before = JSON.stringify(s.store.artifacts.get(beats[0] as string));
    await new Promise((r) => setTimeout(r, 150)); // no heartbeat after return
    expect(JSON.stringify(s.store.artifacts.get(beats[0] as string))).toBe(before);
    expect(listeners(s.proc)).toBe(0);
    expect(readdirSync(s.input.locksDir).filter((f) => f.endsWith('.lock'))).toEqual([]);
  });

  it('Omega init failure ⇒ failed_to_start (never running), exit 3, lock released', async () => {
    const s = setup({ model: '', providers: [] });
    const out = await runSession(s.input);
    expect(out).toMatchObject({
      state: 'failed_to_start',
      exitCode: 3,
      error: { code: 'OMEGA_INIT_FAILED' },
    });
    const st = stateOfRun(s.store);
    expect(st?.session.state).toBe('failed_to_start');
    expect(s.store.eventsOf('session.failed_to_start')).toHaveLength(1);
    const sessionStates = s.store
      .eventsOf('task.state_changed')
      .map((e) => e.data.to)
      .concat(s.store.events.filter((e) => e.type === 'session.completed').map(() => 'completed'));
    expect(sessionStates).toEqual([]);
    expect(readdirSync(s.input.locksDir).filter((f) => f.endsWith('.lock'))).toEqual([]);
    expect(listeners(s.proc)).toBe(0);
  });

  it('second run for the same repository while one is active ⇒ RUN_LOCKED, exit 6; the first is unaffected', async () => {
    const a = setup({ tirionScript: 'setTimeout(()=>{},400)' });
    const first = runSession(a.input);
    await new Promise((r) => setTimeout(r, 100));
    const b = setup();
    const second = await runSession({ ...b.input, locksDir: a.input.locksDir });
    expect(second).toMatchObject({ state: 'failed_to_start', exitCode: 6, error: { code: 'RUN_LOCKED' } });
    expect((await first).state).toBe('completed');
  });

  it('--start-at: session.scheduled, then the run starts no earlier than the start time', async () => {
    const at = new Date(Date.now() + 400);
    const s = setup({ startAt: at });
    const out = await runSession(s.input);
    expect(out.state).toBe('completed');
    const scheduled = s.store.eventsOf('session.scheduled')[0];
    expect(scheduled?.data.startAt).toBe(at.toISOString());
    const firstDiscovery = s.store.eventsOf('discovery.started')[0];
    expect(Date.parse(firstDiscovery?.ts as string)).toBeGreaterThanOrEqual(at.getTime() - 5);
  });

  it('SIGTERM during the scheduled wait ⇒ stopped before start, exit 0, Omega never initialised', async () => {
    const s = setup({ startAt: new Date(Date.now() + 60_000) });
    const done = runSession(s.input);
    await new Promise((r) => setTimeout(r, 100));
    s.proc.emit('SIGTERM');
    const out = await done;
    expect(out).toMatchObject({ state: 'stopped', exitCode: 0 });
    expect(s.prepared()).toBe(0);
    expect(stateOfRun(s.store)?.session.state).toBe('stopped');
    expect(s.store.eventsOf('session.shutdown_requested')[0]?.data.signal).toBe('SIGTERM');
    expect(readdirSync(s.input.locksDir).filter((f) => f.endsWith('.lock'))).toEqual([]);
  });

  it('SIGTERM during a repair ⇒ task interrupted, session stopped, exit 0; a second signal forces 130', async () => {
    const s = setup({ tirionScript: 'setTimeout(()=>{},5000)' });
    const done = runSession(s.input);
    for (let i = 0; i < 100 && !s.store.eventsOf('task.started').length; i++)
      await new Promise((r) => setTimeout(r, 30));
    s.proc.emit('SIGTERM');
    s.proc.emit('SIGTERM');
    const out = await done;
    expect(s.exits).toEqual([130]);
    expect(out).toMatchObject({ state: 'stopped', exitCode: 0 });
    const st = stateOfRun(s.store);
    expect(st?.session.state).toBe('stopped');
    expect(Object.values(st?.tasks ?? {})[0]?.state).toBe('interrupted');
    expect(s.store.flushed).toBeGreaterThan(0);
  });

  it('the STOP file (nightguard stop) stops a running session the same way', async () => {
    const s = setup({ tirionScript: 'setTimeout(()=>{},5000)' });
    let runId = '';
    const done = runSession({ ...s.input, onStarted: (id) => (runId = id) });
    for (let i = 0; i < 100 && !s.store.eventsOf('task.started').length; i++)
      await new Promise((r) => setTimeout(r, 30));
    await writeStopFile(s.input.runsDir, runId as never);
    const out = await done;
    expect(out).toMatchObject({ state: 'stopped', reason: 'stop_requested', exitCode: 0 });
    expect(existsSync(join(s.input.locksDir, `${REPO}.lock`))).toBe(false);
  });

  it('a failure outside the engine never leaves the session running', async () => {
    const s = setup();
    const out = await runSession({
      ...s.input,
      prepareRun: async () => {
        throw new Error('boom');
      },
    });
    expect(out).toMatchObject({ state: 'failed', exitCode: 1 });
    expect(stateOfRun(s.store)?.session.state).toBe('failed_to_start');
    expect(listeners(s.proc)).toBe(0);
  });

  it('exit codes follow doc 04 §4.1', () => {
    const e = (code: Parameters<typeof makeError>[0]) => exitCodeFor(makeError(code, 'x', 't', 'o'));
    expect([
      e('RUN_LOCKED'),
      e('RUN_NOT_FOUND'),
      e('NOT_IMPLEMENTED'),
      e('RECOVERY_UNSAFE'),
      e('OMEGA_INIT_FAILED'),
      e('AGENT_RUN_FAILED'),
    ]).toEqual([6, 4, 2, 5, 3, 1]);
  });
});
