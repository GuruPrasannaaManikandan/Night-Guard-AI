/**
 * End-to-end slice through prepareRun: REAL Omega runtime (agents, tools, native handoff, hooks) and REAL
 * Omega SubagentSupervisor + LocalSandbox spawning a stand-in "tirion" node process. Other owners'
 * services are test fakes. Covers F39–F46 together and F77/F78 on the subagent path.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { executionIdOf } from '../../src/contracts/ids.js';
import type { ExecutionLimits } from '../../src/contracts/orchestration.js';
import type { Task } from '../../src/contracts/tasks.js';
import type { VerificationResult } from '../../src/contracts/verification.js';
import { makeError } from '../../src/core/errors.js';
import { prepareRun } from '../../src/orchestration/composition.js';
import { resolveLimits } from '../../src/runtime/limits.js';
import { RUN_ID, harness, session } from '../fakes/fixtures.js';
import { nightguardModel } from '../fakes/omegaModels.js';
import { fakeServices, issue } from '../fakes/services.js';
import type { FakeOptions } from '../fakes/services.js';

async function slice(
  o: FakeOptions & {
    tirionTimeoutSec?: number;
    tirionGraceMs?: number;
    maxAttempts?: number;
    limits?: Partial<ExecutionLimits>;
  } = {},
  adjust: (services: ReturnType<typeof fakeServices>) => void = () => undefined,
) {
  const h = await harness();
  const services = fakeServices(h.store, { issues: [issue('A')], ...o });
  adjust(services);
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
    ...o.limits,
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

  it('the verification result is stored under the id the task keeps, so it can be published (C21)', async () => {
    // Deeraj's rule on both sides (VerificationPipeline.verify, PrService guard): the pipeline stores the
    // result under the execution id it is given; PrService looks it up by task.lastExecutionId.
    const stored = new Map<string, VerificationResult>();
    const r = await slice({}, (s) => {
      const verify = s.verification.verify.bind(s.verification);
      s.verification.verify = async (execution, plan, ws) => {
        const result = await verify(execution, plan, ws);
        stored.set(execution.executionId, result);
        return result;
      };
      const create = s.prs.createForAcceptedTask.bind(s.prs);
      s.prs.createForAcceptedTask = async (task, result) =>
        stored.get(task.lastExecutionId ?? '')?.decision === 'accepted'
          ? create(task, result)
          : { ok: false, error: makeError('ILLEGAL_STATE', 'no persisted accepted result', 't', 'pr') };
    });
    await r.engine.start(session());
    const t = Object.values(r.store.states.get(RUN_ID)?.tasks ?? {})[0] as Task;
    expect([...stored.keys()]).toEqual([executionIdOf(t.taskId, 1, 'verify')]);
    expect(t.lastExecutionId).toBe(executionIdOf(t.taskId, 1, 'verify'));
    expect(t.pullRequest?.number).toBe(7);
    await r.runtime.dispose();
  });

  it('a verification may take longer than one Omega run: its steps have their own limits', async () => {
    const r = await slice({ maxAttempts: 1, limits: { omegaMaxRunDurationMs: 1_000 } }, (s) => {
      const verify = s.verification.verify.bind(s.verification);
      s.verification.verify = async (...a) => {
        await new Promise((done) => setTimeout(done, 2_500)); // build, tests, scan: minutes in a real project
        return verify(...a);
      };
    });
    await r.engine.start(session());
    expect(Object.values(r.store.states.get(RUN_ID)?.tasks ?? {})[0]?.state).toBe('accepted');
    expect(r.store.eventsOf('limit.exceeded')).toEqual([]);
    await r.runtime.dispose();
  });

  it('a verification past its limit is cancelled, and has stopped before the next attempt starts', async () => {
    const log: string[] = [];
    const r = await slice(
      { maxAttempts: 2, limits: { omegaMaxRunDurationMs: 300, verificationTimeoutSec: 1 } },
      (s) => {
        s.verification.verify = (_e, _p, _ws, signal) =>
          new Promise((_resolve, reject) => {
            log.push('verify');
            signal?.addEventListener('abort', () => {
              // ending a process tree takes a moment
              setTimeout(() => (log.push('stopped'), reject(new Error('cancelled'))), 500);
            });
          });
        const reset = s.workspaces.reset.bind(s.workspaces);
        s.workspaces.reset = (ws) => (log.push('reset'), reset(ws));
      },
    );
    await r.engine.start(session());
    expect(log).toEqual(['reset', 'verify', 'stopped', 'reset', 'verify', 'stopped']);
    expect(r.store.eventsOf('limit.exceeded')[0]?.data).toMatchObject({ limit: 'verificationTimeoutSec' });
    await r.runtime.dispose();
  });

  it('F77: a stop request reaches the running verification', async () => {
    let cancelled = false;
    let started: () => void = () => undefined;
    const running = new Promise<void>((done) => (started = done));
    const r = await slice({}, (s) => {
      s.verification.verify = (_e, _p, _ws, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => ((cancelled = true), reject(new Error('cancelled'))));
          started();
        });
    });
    const done = r.engine.start(session());
    await running;
    const at = Date.now();
    await r.engine.requestStop('SIGTERM');
    await done;
    expect(cancelled).toBe(true);
    expect(Date.now() - at).toBeLessThan(10_000); // not the 30 s shutdown grace
    expect(Object.values(r.store.states.get(RUN_ID)?.tasks ?? {})[0]?.state).toBe('interrupted');
    await r.runtime.dispose();
  }, 45_000);

  it('publishes exactly the accepted revision, then removes the worktree; a failed PR keeps it', async () => {
    for (const prOk of [true, false]) {
      const log: unknown[] = [];
      const r = await slice({}, (s) => {
        s.workspaces.commit = async (_ws, _t, _m, revision) => (
          log.push(['commit', revision]),
          'c'.repeat(40)
        );
        s.workspaces.remove = async () => void log.push(['remove']);
        if (!prOk)
          s.prs.createForAcceptedTask = async () => ({
            ok: false,
            error: makeError('PR_CREATE_FAILED', 'GitHub is down', 'test', 'pr'),
          });
      });
      await r.engine.start(session());
      expect(log).toEqual(prOk ? [['commit', 'rev-0'], ['remove']] : [['commit', 'rev-0']]);
      await r.runtime.dispose();
    }
  });

  it('a worktree left over from a killed repair is reset before Tirion starts', async () => {
    const calls: string[] = [];
    const r = await slice({}, (s) => {
      const { create, reset } = s.workspaces;
      // As WorkspaceManager does after a crash: `create` hands back the existing, possibly dirty worktree.
      s.workspaces.create = (t, sha) => (calls.push('create'), create.call(s.workspaces, t, sha));
      s.workspaces.reset = (ws) => (calls.push('reset'), reset.call(s.workspaces, ws));
      const prepare = s.repair.prepare.bind(s.repair);
      s.repair.prepare = (p, ws, n) => (calls.push('repair'), prepare(p, ws, n));
    });
    await r.engine.start(session());
    expect(calls).toEqual(['create', 'reset', 'repair']);
    await r.runtime.dispose();
  });

  it('a verification result for another execution is not accepted', async () => {
    const r = await slice({ maxAttempts: 1 }, (s) => {
      const verify = s.verification.verify.bind(s.verification);
      s.verification.verify = async (e, plan, ws) => ({
        ...(await verify(e, plan, ws)),
        executionId: 'x-other',
      });
    });
    await r.engine.start(session());
    const t = Object.values(r.store.states.get(RUN_ID)?.tasks ?? {})[0];
    expect(t?.state).toBe('failed');
    expect(r.services.calls.some((c) => c.startsWith('pr:'))).toBe(false);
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
