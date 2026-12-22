/**
 * LIVE (doc 01 §7): F39 init + probe and F41/F42 scout → planner handoff against a REAL model provider.
 * Runs only with NG_IT_OMEGA=1 and OMEGA_MODEL plus the provider key in the environment (never in files).
 * Other owners' services are test fakes; the model calls, Omega runtime and handoff routing are real.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildToolset } from '../../src/agents/tools.js';
import { LLM_AGENT_DEFINITIONS } from '../../src/agents/definitions.js';
import { discoveryTaskIdOf, executionIdOf } from '../../src/contracts/ids.js';
import { DiscoverStage } from '../../src/core/workflows/techDebtWorkflow.js';
import { AgentStatusTracker } from '../../src/orchestration/AgentStatusTracker.js';
import { OmegaRuntimeFactory } from '../../src/orchestration/OmegaRuntimeFactory.js';
import { buildOmega } from '../../src/runtime/omega.js';
import { RUN_ID, harness } from '../fakes/fixtures.js';
import { BASE_SHA, REPO_ID, fakeServices } from '../fakes/services.js';

const live = process.env.NG_IT_OMEGA === '1' && !!process.env.OMEGA_MODEL;

describe.skipIf(!live)('LIVE Omega (NG_IT_OMEGA=1)', () => {
  const model = process.env.OMEGA_MODEL as string;
  const storeDir = () => mkdtempSync(join(tmpdir(), 'ng-live-'));

  it('F39: real provider initialises five agents and passes the liveness probe', async () => {
    const h = await harness();
    const tracker = new AgentStatusTracker({
      runId: RUN_ID,
      store: h.store,
      bus: h.bus,
      staleAfterMs: 60_000,
    });
    const r = await new OmegaRuntimeFactory({ bus: h.bus, tracker }).create(
      RUN_ID,
      { model, storeDir: storeDir(), maxRunDurationMs: 120_000 },
      buildToolset(fakeServices(h.store)),
    );
    expect(r.ok, r.ok ? '' : r.error.message).toBe(true);
    expect(h.store.eventsOf('agent.initialised')).toHaveLength(5);
    if (r.ok) await r.value.handle.dispose();
  }, 120_000);

  it('F41/F42: the real model calls the scout tools and hands off to the planner', async () => {
    const h = await harness();
    const runtime = buildOmega(
      { model, storeDir: storeDir(), maxRunDurationMs: 180_000 },
      LLM_AGENT_DEFINITIONS,
      buildToolset(fakeServices(h.store)),
    );
    const dt = discoveryTaskIdOf(RUN_ID, 1);
    const r = await new DiscoverStage(runtime, { maxRunDurationMs: 180_000, maxHandoffs: 1 }).run(
      {
        repositoryPath: '/repo',
        exclude: [],
        repositoryId: REPO_ID,
        baseSha: BASE_SHA,
        discoveryTaskId: dt,
        maxAttempts: 2,
      },
      {
        runId: RUN_ID,
        workItemId: dt,
        attempt: 1,
        executionId: executionIdOf(dt, 1, 'discover'),
        signal: new AbortController().signal,
        emit: h.bus.emit.bind(h.bus),
      },
    );
    expect(r.ok, r.ok ? '' : r.error.message).toBe(true);
    if (r.ok) {
      console.log('handoff', r.value.plannerHandoff, r.value.handoffChain.join('>'));
      expect(r.value.planner.plans.length).toBeGreaterThan(0);
    }
    await runtime.dispose();
  }, 240_000);
});
