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
import { discoveryTaskIdOf } from '../../src/contracts/ids.js';
import type { RecoveryRecord } from '../../src/contracts/persistence.js';
import { makeError } from '../../src/core/errors.js';
import { DefaultEventBus } from '../../src/orchestration/EventBus.js';
import { prepareRun } from '../../src/orchestration/composition.js';
import { exitCodeFor, resumeSession, runSession } from '../../src/orchestration/runSession.js';
import type { ResumeSessionInput, RunSessionInput } from '../../src/orchestration/runSession.js';
import type { RecoveryService } from '../../src/orchestration/ports.js';
import { SessionManager } from '../../src/runtime/SessionManager.js';
import { resolveLimits } from '../../src/runtime/limits.js';
import { writeStopFile } from '../../src/runtime/ShutdownController.js';
import { MemoryStateStore } from '../fakes/MemoryStateStore.js';
import { REDACTOR, RUN_ID, session as fixtureSession, task } from '../fakes/fixtures.js';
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

  it('C23: an accepted repair whose publishing failed ⇒ exit 1 and named, never a clean success', async () => {
    const s = setup({ issues: [issue('A'), issue('B')] });
    const create = s.services.prs.createForAcceptedTask.bind(s.services.prs);
    s.services.prs.createForAcceptedTask = async (t, r) =>
      t.issueId === 'sonar:A'
        ? { ok: false, error: makeError('PR_CREATE_FAILED', 'GitHub is down', 'test', 'pr') }
        : create(t, r);
    const out = await runSession(s.input);
    const tasks = Object.values(stateOfRun(s.store)?.tasks ?? {});
    const failed = tasks.find((t) => t.issueId === 'sonar:A');
    expect(tasks.map((t) => t.state)).toEqual(['accepted', 'accepted']);
    expect(failed?.lastError?.code).toBe('PR_CREATE_FAILED');
    expect(out).toMatchObject({ state: 'completed', exitCode: 1, unpublished: [failed?.taskId] });
    expect(s.store.eventsOf('session.completed')[0]?.data).toMatchObject({
      summary: { unpublished: [failed?.taskId] },
    });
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

describe('resumeSession lifecycle (nightguard resume)', () => {
  const record: RecoveryRecord = {
    runId: RUN_ID,
    recoveredAt: new Date().toISOString(),
    fromCheckpointSeq: 1,
    completed: [],
    toResume: [],
    needsHuman: [],
    outcome: 'recovered',
  };

  /** A run another process left behind: one queued, planned task; session `running`, 10 h old. */
  async function crashed(o: Parameters<typeof setup>[0] = {}, recovery: Partial<RecoveryService> = {}) {
    const s = setup(o);
    const t = task('A', { planId: 'p-A' });
    await s.store.createRun({
      ...fixtureSession(),
      state: 'running',
      startedAt: new Date(Date.now() - 10 * 3_600_000).toISOString(),
    });
    const planned = s.services.planner.plan({
      runId: RUN_ID,
      repositoryId: REPO,
      baseSha: 'b'.repeat(40),
      discoveryTaskId: discoveryTaskIdOf(RUN_ID, 1),
      issue: issue('A'),
      risk: s.services.risk.assess(issue('A'), {} as never),
      prioritised: { issueId: 'sonar:A', score: 1, rank: 1, rationale: '', queue: 'executable' },
      scan: {} as never,
      maxAttempts: 2,
    });
    if (!planned.ok) throw new Error('plan');
    await s.store.update(RUN_ID, (st) => {
      st.tasks[t.taskId] = { ...t, planId: planned.value.plan.planId };
      st.plans[planned.value.plan.planId] = planned.value.plan;
      st.discoveries[discoveryTaskIdOf(RUN_ID, 1)] = {
        discoveryTaskId: discoveryTaskIdOf(RUN_ID, 1),
        runId: RUN_ID,
        cycle: 1,
        state: 'completed',
        startedAt: st.session.startedAt,
        createdTaskIds: [t.taskId],
        linkedTaskIds: [],
      };
    });
    const seen: string[] = [];
    const sessionState = () => s.store.states.get(RUN_ID)?.session.state;
    const service: RecoveryService = {
      plan: async () => {
        seen.push(`plan:${sessionState()}`);
        return { ok: true, value: record };
      },
      apply: async () => void seen.push(`apply:${sessionState()}`),
      ...recovery,
    };
    const { session: _new, ...rest } = s.input;
    const input: ResumeSessionInput = {
      ...rest,
      runId: RUN_ID,
      repositoryId: REPO,
      prepare: { ...s.input.prepare, services: { ...s.services, recovery: service } },
    };
    return { ...s, input, seen, sessionState, taskId: t.taskId };
  }
  const locks = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.lock')) : []);

  it('plan → recovering → apply → running → completed; heartbeat, lock and handlers like a new run', async () => {
    const s = await crashed();
    await writeStopFile(s.input.runsDir, RUN_ID); // how the previous process was stopped
    let lockedDuringPlan = false;
    const out = await resumeSession({
      ...s.input,
      onPlanned: () => (lockedDuringPlan = locks(s.input.locksDir).length === 1),
    });
    expect(out).toMatchObject({ state: 'completed', reason: 'idle', runId: RUN_ID, exitCode: 0 });
    expect(s.seen).toEqual(['plan:running', 'apply:recovering']);
    expect(lockedDuringPlan).toBe(true);
    expect(s.store.states.get(RUN_ID)?.tasks[s.taskId]?.state).toBe('accepted');
    expect([...s.store.artifacts.keys()].some((k) => k.endsWith('heartbeat.json'))).toBe(true);
    expect(locks(s.input.locksDir)).toEqual([]);
    expect(listeners(s.proc)).toBe(0);
  });

  it('SIGTERM during a resumed repair ⇒ task interrupted, session stopped, lock released', async () => {
    const s = await crashed({ tirionScript: 'setTimeout(()=>{},5000)' });
    const done = resumeSession(s.input);
    for (let i = 0; i < 100 && !s.store.eventsOf('task.started').length; i++)
      await new Promise((r) => setTimeout(r, 30));
    s.proc.emit('SIGTERM');
    expect(await done).toMatchObject({ state: 'stopped', exitCode: 0 });
    expect(s.store.states.get(RUN_ID)?.tasks[s.taskId]?.state).toBe('interrupted');
    expect(locks(s.input.locksDir)).toEqual([]);
  });

  it('refusals leave the persisted run untouched: locked 6, unknown run 4, wrong repository 5, unsafe plan 5', async () => {
    const a = await crashed();
    const holder = new SessionManager({ store: a.store, bus: a.bus, locksDir: a.input.locksDir });
    expect((await holder.lockForResume(REPO, 'ng-20261222-000000-ffffff')).ok).toBe(true);
    const before = JSON.stringify(a.store.states.get(RUN_ID));
    expect(await resumeSession(a.input)).toMatchObject({ exitCode: 6, error: { code: 'RUN_LOCKED' } });
    expect(locks(a.input.locksDir)).toHaveLength(1); // the other run keeps its lock
    await holder.release(REPO, 'ng-20261222-000000-ffffff');

    const unknown = await resumeSession({ ...a.input, runId: 'ng-20261222-000000-eeeeee' });
    expect(unknown).toMatchObject({ exitCode: 4, error: { code: 'RUN_NOT_FOUND' } });
    const wrong = await resumeSession({ ...a.input, repositoryId: 'fedcba654321' });
    expect(wrong).toMatchObject({ exitCode: 5, error: { code: 'RECOVERY_UNSAFE' } });
    expect(a.seen).toEqual([]);
    expect(JSON.stringify(a.store.states.get(RUN_ID))).toBe(before);

    const b = await crashed(
      {},
      { plan: async () => ({ ok: false, error: makeError('RECOVERY_UNSAFE', 'no checkpoint', 't', 'p') }) },
    );
    expect(await resumeSession(b.input)).toMatchObject({ state: 'failed_to_start', exitCode: 5 });
    expect(b.sessionState()).toBe('running');
    expect([...locks(a.input.locksDir), ...locks(b.input.locksDir)]).toEqual([]);
  });

  it('apply fails ⇒ session failed, exit 5; Omega init fails ⇒ exit 3 and the run stays resumable', async () => {
    const a = await crashed(
      {},
      {
        apply: async () => {
          throw new Error('git reset failed');
        },
      },
    );
    expect(await resumeSession(a.input)).toMatchObject({
      state: 'failed',
      exitCode: 5,
      error: { code: 'RECOVERY_UNSAFE' },
    });
    expect(a.sessionState()).toBe('failed');
    const b = await crashed({ model: '', providers: [] });
    expect(await resumeSession(b.input)).toMatchObject({ state: 'failed_to_start', exitCode: 3 });
    expect(b.sessionState()).toBe('interrupted');
    expect([...locks(a.input.locksDir), ...locks(b.input.locksDir)]).toEqual([]);
  });
});
