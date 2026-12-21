/**
 * F39 / F41 / F42 against the REAL Omega 1.9.0 runtime (createOmega, agent, tool, handoff routing, hooks,
 * DurableRunController store, SubagentSupervisor). Only the model provider is deterministic.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildToolset } from '../../src/agents/tools.js';
import { withScope } from '../../src/agents/scope.js';
import { LLM_AGENT_DEFINITIONS } from '../../src/agents/definitions.js';
import { discoveryTaskIdOf, executionIdOf } from '../../src/contracts/ids.js';
import { DiscoverStage, VerifyStage } from '../../src/core/workflows/techDebtWorkflow.js';
import { AgentStatusTracker } from '../../src/orchestration/AgentStatusTracker.js';
import { OmegaRuntimeFactory } from '../../src/orchestration/OmegaRuntimeFactory.js';
import { buildOmega } from '../../src/runtime/omega.js';
import { RUN_ID, harness } from '../fakes/fixtures.js';
import { nightguardModel } from '../fakes/omegaModels.js';
import { BASE_SHA, REPO_ID, fakeServices, issue } from '../fakes/services.js';

const storeDir = () => mkdtempSync(join(tmpdir(), 'ng-omega-'));

async function setup(model = nightguardModel()) {
  const h = await harness();
  const services = fakeServices(h.store, { issues: [issue('A'), issue('B')] });
  const tracker = new AgentStatusTracker({ runId: RUN_ID, store: h.store, bus: h.bus, staleAfterMs: 60_000 });
  const cfg = { model: 'scripted', storeDir: storeDir(), maxRunDurationMs: 30_000, providers: [model] };
  return { ...h, services, tracker, cfg, model };
}

const ctxFor = (
  workItemId: string,
  executionId: string,
  bus: Awaited<ReturnType<typeof harness>>['bus'],
) => ({
  runId: RUN_ID,
  workItemId,
  attempt: 1,
  executionId,
  signal: new AbortController().signal,
  emit: bus.emit.bind(bus),
});

describe('F39 Agent Initialisation (real Omega runtime)', () => {
  it('registers five agents, probes through Omega and emits agent.initialised per agent', async () => {
    const { store, bus, services, tracker, cfg, model } = await setup();
    const r = await new OmegaRuntimeFactory({ bus, tracker }).create(RUN_ID, cfg, buildToolset(services));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.agents.map((a) => a.agentId)).toEqual([
      'scout',
      'planner',
      'repair',
      'verifier',
      'reporter',
    ]);
    expect(store.eventsOf('agent.initialised').map((e) => e.agentId)).toEqual([
      'scout',
      'planner',
      'repair',
      'verifier',
      'reporter',
    ]);
    expect(tracker.list().every((a) => a.status === 'idle')).toBe(true);
    expect(model.calls).toBe(1); // the liveness probe went through the Omega runtime to the provider
    await r.value.handle.dispose();
  });

  it('missing model ⇒ OMEGA_INIT_FAILED, agents failed, nothing initialised', async () => {
    const { store, bus, services, tracker } = await setup();
    const r = await new OmegaRuntimeFactory({ bus, tracker }).create(
      RUN_ID,
      { model: '', storeDir: storeDir(), maxRunDurationMs: 1000 },
      buildToolset(services),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('OMEGA_INIT_FAILED');
    expect(store.eventsOf('agent.initialised')).toHaveLength(0);
    expect(tracker.list().every((a) => a.status === 'failed')).toBe(true);
  });

  it('a provider that fails the probe ⇒ OMEGA_INIT_FAILED', async () => {
    const { bus, services, tracker, cfg } = await setup(nightguardModel({ failAgents: ['reporter'] }));
    const r = await new OmegaRuntimeFactory({ bus, tracker }).create(RUN_ID, cfg, buildToolset(services));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('OMEGA_INIT_FAILED');
  });

  it('Gemini #5: an empty providers array is "no override", never a crash', async () => {
    const { bus, services, tracker } = await setup();
    // no model and no providers ⇒ a clear OMEGA_INIT_FAILED, not "Cannot read properties of undefined"
    const r = await new OmegaRuntimeFactory({ bus, tracker }).create(
      RUN_ID,
      { model: '', storeDir: storeDir(), maxRunDurationMs: 1000, providers: [] },
      buildToolset(services),
    );
    expect(!r.ok && r.error.code).toBe('OMEGA_INIT_FAILED');
    expect(!r.ok && r.error.message).not.toMatch(/undefined/);
    expect(() =>
      buildOmega(
        { model: '', storeDir: storeDir(), maxRunDurationMs: 1000, providers: [] },
        LLM_AGENT_DEFINITIONS,
        buildToolset(services),
      ),
    ).toThrow('no Omega model configured');
    // a model with providers: [] uses the model's own provider (same path as no providers at all)
    const viaModel = await OmegaRuntimeFactory.probe(
      {
        model: 'nosuchvendor:model',
        storeDir: storeDir(),
        maxRunDurationMs: 1000,
        probeTimeoutMs: 5000,
        providers: [],
      },
      buildToolset(services),
      RUN_ID,
    );
    expect(!viaModel.ok && viaModel.error.message).not.toMatch(/Cannot read properties/);
  });

  it('an unknown real provider spec is rejected at init (no fake success)', async () => {
    const { services } = await setup();
    const r = await OmegaRuntimeFactory.probe(
      { model: 'nosuchvendor:model', storeDir: storeDir(), maxRunDurationMs: 1000, probeTimeoutMs: 5000 },
      buildToolset(services),
      RUN_ID,
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('OMEGA_INIT_FAILED');
  });
});

describe('Discovery through Omega (F41/F42: scout → planner native handoff)', () => {
  const inputs = (dt: string) => ({
    repositoryPath: '/repo',
    exclude: [],
    repositoryId: REPO_ID,
    baseSha: BASE_SHA,
    discoveryTaskId: dt,
    maxAttempts: 2,
  });

  it('scout tools then a native Omega handoff to planner; results come from tool records', async () => {
    const { bus, services, cfg, model } = await setup();
    const runtime = buildOmega(cfg, LLM_AGENT_DEFINITIONS, buildToolset(services));
    const seen: string[] = [];
    const stage = new DiscoverStage(runtime, {
      maxRunDurationMs: 30_000,
      maxHandoffs: 1,
      activity: { started: (a) => void seen.push(`start:${a}`), ended: (a) => void seen.push(`end:${a}`) },
    });
    const dt = discoveryTaskIdOf(RUN_ID, 1);
    const r = await stage.run(inputs(dt), ctxFor(dt, executionIdOf(dt, 1, 'discover'), bus));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.plannerHandoff).toBe('omega');
    expect(r.value.handoffChain).toEqual(['scout', 'planner']);
    expect(r.value.scout.scan.files).toHaveLength(1);
    expect(r.value.planner.plans.map((p) => p.plan.issueId)).toEqual(['sonar:A', 'sonar:B']);
    expect(services.calls.slice(0, 4)).toEqual([
      'repository.connect',
      'scanner.scan',
      'branches.detect',
      'issues.discover',
    ]);
    expect(seen).toEqual(expect.arrayContaining(['start:scout', 'start:planner']));
    expect(model.calls).toBeGreaterThanOrEqual(6);
    await runtime.dispose();
  });

  it('when the scout model does not hand off, the planner is started host-side and recorded as such', async () => {
    const { bus, services, cfg } = await setup(nightguardModel({ scoutHandsOff: false }));
    const runtime = buildOmega(cfg, LLM_AGENT_DEFINITIONS, buildToolset(services));
    const dt = discoveryTaskIdOf(RUN_ID, 2);
    const r = await new DiscoverStage(runtime, { maxRunDurationMs: 30_000, maxHandoffs: 1 }).run(
      inputs(dt),
      ctxFor(dt, executionIdOf(dt, 1, 'discover'), bus),
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.plannerHandoff).toBe('host');
      expect(r.value.planner.plans).toHaveLength(2);
    }
    await runtime.dispose();
  });

  it('an agent that skips a required tool fails the stage with AGENT_RUN_FAILED (fail closed)', async () => {
    const { bus, services, cfg } = await setup(nightguardModel({ tools: { scout: ['scan_repository'] } }));
    const runtime = buildOmega(cfg, LLM_AGENT_DEFINITIONS, buildToolset(services));
    const dt = discoveryTaskIdOf(RUN_ID, 3);
    const r = await new DiscoverStage(runtime, { maxRunDurationMs: 30_000, maxHandoffs: 1 }).run(
      inputs(dt),
      ctxFor(dt, executionIdOf(dt, 1, 'discover'), bus),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('AGENT_RUN_FAILED');
      expect(r.error.message).toMatch(/detect_branches/);
    }
    await runtime.dispose();
  });
});

describe('Verifier through Omega: decision is computed in code', () => {
  it('concurrent verifier runs each see only their own scope', async () => {
    const { bus, services, cfg, store } = await setup();
    const runtime = buildOmega(cfg, LLM_AGENT_DEFINITIONS, buildToolset(services));
    // plan two tasks via the fake planner so verdicts can be keyed
    const plan = (k: string) =>
      services.planner.plan({
        runId: RUN_ID,
        repositoryId: REPO_ID,
        baseSha: BASE_SHA,
        discoveryTaskId: discoveryTaskIdOf(RUN_ID, 1),
        issue: issue(k),
        risk: services.risk.assess(issue(k), {} as never),
        prioritised: { issueId: `sonar:${k}`, score: 1, rank: 1, rationale: '', queue: 'executable' },
        scan: {} as never,
        maxAttempts: 2,
      });
    const a = plan('A');
    const b = plan('B');
    if (!a.ok || !b.ok) throw new Error('plan failed');
    const ws = { path: '/w', branch: 'b', baseSha: BASE_SHA, createdAt: new Date().toISOString() };
    const exec = (taskId: string) => ({
      executionId: executionIdOf(taskId, 1, 'repair'),
      taskId,
      runId: RUN_ID,
      attempt: 1,
      promptId: 'p',
      status: 'succeeded' as const,
      startedAt: new Date().toISOString(),
    });
    const stage = new VerifyStage(runtime, { maxRunDurationMs: 30_000 });
    const [ra, rb] = await Promise.all([
      stage.run(
        { execution: exec(a.value.task.taskId), plan: a.value.plan, workspace: ws },
        ctxFor(a.value.task.taskId, executionIdOf(a.value.task.taskId, 1, 'verify'), bus),
      ),
      stage.run(
        { execution: exec(b.value.task.taskId), plan: b.value.plan, workspace: ws },
        ctxFor(b.value.task.taskId, executionIdOf(b.value.task.taskId, 1, 'verify'), bus),
      ),
    ]);
    expect(ra.ok && ra.value.taskId).toBe(a.value.task.taskId);
    expect(rb.ok && rb.value.taskId).toBe(b.value.task.taskId);
    expect(ra.ok && ra.value.decision).toBe('accepted');
    void store;
    await runtime.dispose();
  });

  it('reports the real Omega run id through ctx.onOmegaRun (F40 omegaRunId)', async () => {
    const { bus, services, cfg } = await setup();
    const runtime = buildOmega(cfg, LLM_AGENT_DEFINITIONS, buildToolset(services));
    const p = services.planner.plan({
      runId: RUN_ID,
      repositoryId: REPO_ID,
      baseSha: BASE_SHA,
      discoveryTaskId: discoveryTaskIdOf(RUN_ID, 1),
      issue: issue('A'),
      risk: services.risk.assess(issue('A'), {} as never),
      prioritised: { issueId: 'sonar:A', score: 1, rank: 1, rationale: '', queue: 'executable' },
      scan: {} as never,
      maxAttempts: 2,
    });
    if (!p.ok) throw new Error('plan failed');
    const id = p.value.task.taskId;
    const ids: string[] = [];
    const ctx = {
      ...ctxFor(id, executionIdOf(id, 1, 'verify'), bus),
      onOmegaRun: (x: string) => void ids.push(x),
    };
    const r = await new VerifyStage(runtime, { maxRunDurationMs: 30_000 }).run(
      {
        execution: {
          executionId: executionIdOf(id, 1, 'repair'),
          taskId: id,
          runId: RUN_ID,
          attempt: 1,
          promptId: 'p',
          status: 'succeeded',
          startedAt: new Date().toISOString(),
        },
        plan: p.value.plan,
        workspace: { path: '/w', branch: 'b', baseSha: BASE_SHA, createdAt: new Date().toISOString() },
      },
      ctx,
    );
    expect(r.ok).toBe(true);
    expect(ids).toHaveLength(1);
    expect(typeof ids[0]).toBe('string');
    expect((ids[0] ?? '').length).toBeGreaterThan(0);
    await runtime.dispose();
  });

  async function verifyInputs(services: ReturnType<typeof fakeServices>) {
    const p = services.planner.plan({
      runId: RUN_ID,
      repositoryId: REPO_ID,
      baseSha: BASE_SHA,
      discoveryTaskId: discoveryTaskIdOf(RUN_ID, 1),
      issue: issue('A'),
      risk: services.risk.assess(issue('A'), {} as never),
      prioritised: { issueId: 'sonar:A', score: 1, rank: 1, rationale: '', queue: 'executable' },
      scan: {} as never,
      maxAttempts: 2,
    });
    if (!p.ok) throw new Error('plan failed');
    const id = p.value.task.taskId;
    return {
      id,
      input: {
        execution: {
          executionId: executionIdOf(id, 1, 'repair'),
          taskId: id,
          runId: RUN_ID,
          attempt: 1,
          promptId: 'p',
          status: 'succeeded' as const,
          startedAt: new Date().toISOString(),
        },
        plan: p.value.plan,
        workspace: { path: '/w', branch: 'b', baseSha: BASE_SHA, createdAt: new Date().toISOString() },
      },
    };
  }

  it('F40: the verifier runs as an Omega durable run; its id is known before the agent runs', async () => {
    const { bus, services, cfg, model } = await setup();
    const runtime = buildOmega(cfg, LLM_AGENT_DEFINITIONS, buildToolset(services));
    const { id, input } = await verifyInputs(services);
    let callsAtId = -1;
    const ctx = {
      ...ctxFor(id, executionIdOf(id, 1, 'verify'), bus),
      onOmegaRun: () => void (callsAtId = model.calls),
    };
    const r = await new VerifyStage(runtime, { maxRunDurationMs: 30_000 }).run(input, ctx);
    expect(r.ok).toBe(true);
    expect(callsAtId).toBe(0); // reported at submit, before any model turn
    expect(model.calls).toBeGreaterThan(0);
    await runtime.dispose();
  });

  it('F78: a verifier exceeding omega.maxRunDurationMs fails with limit.exceeded (real Omega deadline)', async () => {
    const { bus, services, cfg, store } = await setup(nightguardModel({ delayMs: { verifier: 3_000 } }));
    const runtime = buildOmega(cfg, LLM_AGENT_DEFINITIONS, buildToolset(services));
    const { id, input } = await verifyInputs(services);
    const t0 = Date.now();
    const r = await new VerifyStage(runtime, { maxRunDurationMs: 300 }).run(
      input,
      ctxFor(id, executionIdOf(id, 1, 'verify'), bus),
    );
    expect(Date.now() - t0).toBeLessThan(2_500);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('AGENT_RUN_FAILED');
      expect(r.error.details).toMatchObject({ timedOut: true });
    }
    expect(store.eventsOf('limit.exceeded')[0]?.data).toMatchObject({
      limit: 'omegaMaxRunDurationMs',
      value: 300,
    });
    await runtime.dispose();
  });

  it('F77/F78: aborting the stage signal cancels the durable run; it is not reported as a timeout', async () => {
    const { bus, services, cfg, store } = await setup(nightguardModel({ delayMs: { verifier: 3_000 } }));
    const runtime = buildOmega(cfg, LLM_AGENT_DEFINITIONS, buildToolset(services));
    const { id, input } = await verifyInputs(services);
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error('shutdown')), 150);
    const t0 = Date.now();
    const r = await new VerifyStage(runtime, { maxRunDurationMs: 30_000 }).run(input, {
      ...ctxFor(id, executionIdOf(id, 1, 'verify'), bus),
      signal: ac.signal,
    });
    expect(Date.now() - t0).toBeLessThan(2_500);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.details).toMatchObject({ timedOut: false });
    expect(store.eventsOf('limit.exceeded')).toHaveLength(0);
    await runtime.dispose();
  });

  it('F41: a model failure inside the verifier run fails the stage with AGENT_RUN_FAILED', async () => {
    const { bus, services, cfg } = await setup(nightguardModel({ failAgents: ['verifier'] }));
    const runtime = buildOmega(cfg, LLM_AGENT_DEFINITIONS, buildToolset(services));
    const { id, input } = await verifyInputs(services);
    const r = await new VerifyStage(runtime, { maxRunDurationMs: 30_000 }).run(
      input,
      ctxFor(id, executionIdOf(id, 1, 'verify'), bus),
    );
    expect(!r.ok && r.error.code).toBe('AGENT_RUN_FAILED');
    expect(!r.ok && r.error.message).toMatch(/failed/);
    await runtime.dispose();
  });

  it('F72: a durable run parked for human input is a non-retryable failure (stub runtime)', async () => {
    const { bus } = await setup();
    const stub = {
      submitDurable: async () => 'durable-1',
      dispatchDurable: async () => ({ durableRunId: 'durable-1', status: 'waiting_for_input' }),
    } as unknown as ConstructorParameters<typeof VerifyStage>[0];
    const r = await new VerifyStage(stub, { maxRunDurationMs: 30_000 }).run(
      {
        execution: {
          executionId: 'x',
          taskId: 't-0000000000000001',
          runId: RUN_ID,
          attempt: 1,
          promptId: 'p',
          status: 'succeeded',
          startedAt: '',
        },
        plan: {} as never,
        workspace: {} as never,
      },
      ctxFor('t-0000000000000001', 'x-t-0000000000000001-1-verify', bus),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.retryable).toBe(false);
      expect(r.error.message).toMatch(/asked for input/);
    }
  });

  it('tool calls outside an execution scope never crash and record nothing', async () => {
    const { services } = await setup();
    const tools = buildToolset(services);
    const out = await (
      tools.verifier[0] as { execute: (a: Record<string, unknown>) => Promise<unknown> }
    ).execute({});
    expect(out).toMatchObject({ ok: false });
    const { records } = await withScope(
      { runId: RUN_ID, workItemId: 'x', executionId: 'x', inputs: {} },
      async () => 1,
    );
    expect(records).toEqual([]);
  });
});
