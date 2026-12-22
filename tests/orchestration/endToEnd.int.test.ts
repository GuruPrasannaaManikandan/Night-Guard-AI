/**
 * End-to-end slice through prepareRun: REAL Omega runtime (agents, tools, native handoff, hooks) and REAL
 * Omega SubagentSupervisor + LocalSandbox spawning a stand-in "tirion" node process. Other owners'
 * services are test fakes. Covers F39–F46 together and F77/F78 on the subagent path.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { prepareRun } from '../../src/orchestration/composition.js';
import { resolveLimits } from '../../src/runtime/limits.js';
import { RUN_ID, harness, session } from '../fakes/fixtures.js';
import { nightguardModel } from '../fakes/omegaModels.js';
import { fakeServices, issue } from '../fakes/services.js';
import type { FakeOptions } from '../fakes/services.js';

async function slice(
  o: FakeOptions & { tirionTimeoutSec?: number; tirionGraceMs?: number; maxAttempts?: number } = {},
) {
  const h = await harness();
  const services = fakeServices(h.store, { issues: [issue('A')], ...o });
  const limits = {
    ...resolveLimits({
      limits: {
        maxConcurrentTasks: 1,
        maxTasksPerRun: 5,
        maxAttempts: o.maxAttempts ?? 2,
        maxDurationMinutes: 30,
        rediscoverEveryMinutes: 60,
        stopWhenIdle: true,
      },
    }),
    tirionTimeoutSec: o.tirionTimeoutSec ?? 900,
  };
  const prepared = await prepareRun({
    runId: RUN_ID,
    bus: h.bus,
    services,
    omega: {
      model: 'scripted',
      storeDir: mkdtempSync(join(tmpdir(), 'ng-e2e-')),
      maxRunDurationMs: 30_000,
      providers: [nightguardModel()],
    },
    limits,
    tirionSecretEnv: ['OPENAI_API_KEY', 'GITHUB_TOKEN'],
    ...(o.tirionGraceMs !== undefined ? { tirionGraceMs: o.tirionGraceMs } : {}),
    discoverInputs: { repositoryPath: '/repo', exclude: [] },
  });
  if (!prepared.ok) throw new Error(prepared.error.message);
  return { ...h, services, ...prepared.value };
}

describe('end-to-end slice on real Omega', () => {
  it('discovers, repairs through the subagent supervisor, verifies, accepts, publishes and reports', async () => {
    const r = await slice();
    const out = await r.engine.start(session());
    expect(out.state).toBe('completed');
    const tasks = Object.values(r.store.states.get(RUN_ID)?.tasks ?? {});
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ state: 'accepted', attempt: 1 });
    expect(tasks[0]?.pullRequest?.number).toBe(7);
    expect(r.services.calls).toEqual(
      expect.arrayContaining([
        'tirion:succeeded:0',
        'verify:A:accepted',
        'pr:sonar:A',
        'report.render:narrative',
      ]),
    );
    expect(r.subagentSessions.size).toBe(1);
    const types = r.store.events.map((e) => e.type);
    for (const t of [
      'agent.initialised',
      'discovery.started',
      'task.handoff',
      'task.assigned',
      'task.started',
      'task.finished',
      'session.completed',
    ]) {
      expect(types).toContain(t);
    }
    // F44: repair agent went idle → running → idle; scout/planner were driven by Omega lifecycle hooks
    const statusChanges = r.store
      .eventsOf('agent.status_changed')
      .map((e) => `${String(e.agentId)}:${String(e.data.to)}`);
    expect(statusChanges).toEqual(
      expect.arrayContaining([
        'scout:running',
        'planner:running',
        'repair:running',
        'repair:idle',
        'verifier:running',
        'reporter:running',
      ]),
    );
    await r.runtime.dispose();
  });

  it('a Tirion exit code 1 is retried, then failed with retries_exhausted', async () => {
    const r = await slice({ tirionScript: 'process.exit(1)' });
    await r.engine.start(session());
    const t = Object.values(r.store.states.get(RUN_ID)?.tasks ?? {})[0];
    expect(t).toMatchObject({ state: 'failed', attempt: 2, stateReason: 'retries_exhausted' });
    expect(r.services.calls.filter((c) => c === 'tirion:failed:1')).toHaveLength(2);
    await r.runtime.dispose();
  });

  it('F78: the supervisor timeout stops a hung Tirion and emits limit.exceeded', async () => {
    const r = await slice({
      tirionScript: 'setInterval(()=>{},1000)',
      tirionTimeoutSec: 0.5,
      tirionGraceMs: 0,
      maxAttempts: 1,
    });
    await r.engine.start(session());
    // Omega kills the hung process; its exit code is platform-dependent (1 on Windows), the status is not.
    expect(r.services.calls.some((c) => c.startsWith('tirion:timed_out:'))).toBe(true);
    expect(r.store.eventsOf('limit.exceeded').map((e) => e.data.limit)).toContain('tirionTimeoutSec');
    const t = Object.values(r.store.states.get(RUN_ID)?.tasks ?? {})[0];
    expect(t?.state).toBe('failed');
    await r.runtime.dispose();
  }, 30_000);

  it('F77: stopping during a repair cancels the subagent and leaves the task interrupted', async () => {
    const r = await slice({ tirionScript: 'setInterval(()=>{},1000)' });
    const done = r.engine.start(session());
    for (let i = 0; i < 100 && r.subagentSessions.size === 0; i++)
      await new Promise((res) => setTimeout(res, 50));
    expect(r.subagentSessions.size).toBe(1);
    await r.engine.requestStop('SIGTERM');
    const out = await done;
    expect(out.state).toBe('stopped');
    const t = Object.values(r.store.states.get(RUN_ID)?.tasks ?? {})[0];
    expect(t?.state).toBe('interrupted');
    expect(r.store.eventsOf('session.stopped')).toHaveLength(1);
    await r.runtime.dispose();
  }, 30_000);

  it('the Tirion sandbox receives the provider key but never GITHUB_TOKEN (real LocalSandbox)', async () => {
    const saved = { g: process.env.GITHUB_TOKEN, o: process.env.OPENAI_API_KEY };
    process.env.GITHUB_TOKEN = 'ghp_' + 'x'.repeat(36);
    process.env.OPENAI_API_KEY = 'sk-test-only';
    try {
      const r = await slice({
        tirionScript:
          "process.exit(process.env.GITHUB_TOKEN ? 3 : process.env.OPENAI_API_KEY === 'sk-test-only' ? 0 : 4)",
        maxAttempts: 1,
      });
      await r.engine.start(session());
      expect(r.services.calls).toContain('tirion:succeeded:0');
      await r.runtime.dispose();
    } finally {
      if (saved.g === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = saved.g;
      if (saved.o === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = saved.o;
    }
  });
});
