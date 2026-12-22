import { describe, expect, it } from 'vitest';
import { AgentStatusTracker } from '../../src/orchestration/AgentStatusTracker.js';
import { makeError } from '../../src/core/errors.js';
import { RUN_ID, harness } from '../fakes/fixtures.js';

async function setup(start = new Date('2026-12-22T01:00:00.000Z')) {
  const h = await harness();
  let now = start;
  const tracker = new AgentStatusTracker({
    runId: RUN_ID,
    store: h.store,
    bus: h.bus,
    staleAfterMs: 60_000,
    now: () => now,
  });
  return { ...h, tracker, advance: (ms: number) => (now = new Date(now.getTime() + ms)) };
}

describe('AgentStatusTracker (F44)', () => {
  it('success run shows initialising → idle → running → idle, with run and agent ids', async () => {
    const { tracker, store } = await setup();
    await tracker.register(['repair']);
    await tracker.set('repair', 'idle');
    await tracker.begin('repair', 't-0000000000000001');
    await tracker.end('repair', 't-0000000000000001');
    const changes = store
      .eventsOf('agent.status_changed')
      .map((e) => `${String(e.data.from)}>${String(e.data.to)}`);
    expect(changes).toEqual([
      'unregistered>initialising',
      'initialising>idle',
      'idle>running',
      'running>idle',
    ]);
    for (const e of store.eventsOf('agent.status_changed')) {
      expect(e.runId).toBe(RUN_ID);
      expect(e.agentId).toBe('repair');
    }
    expect(store.states.get(RUN_ID)?.agents.repair?.status).toBe('idle');
  });

  it('failure run shows running → failed with the error recorded', async () => {
    const { tracker, store } = await setup();
    await tracker.register(['verifier']);
    await tracker.set('verifier', 'idle');
    await tracker.begin('verifier', 't-0000000000000002');
    const error = makeError('AGENT_RUN_FAILED', 'model down', 'x', 'y');
    await tracker.set('verifier', 'failed', { error });
    expect(tracker.get('verifier')?.status).toBe('failed');
    expect(tracker.get('verifier')?.lastError?.code).toBe('AGENT_RUN_FAILED');
    expect(tracker.isAvailable('verifier')).toBe(false);
    expect(store.eventsOf('agent.status_changed').at(-1)?.data).toMatchObject({
      from: 'running',
      to: 'failed',
    });
  });

  it('stays running while concurrent tasks remain', async () => {
    const { tracker } = await setup();
    await tracker.register(['repair']);
    await tracker.set('repair', 'idle');
    await tracker.begin('repair', 't-000000000000000a');
    await tracker.begin('repair', 't-000000000000000b');
    await tracker.end('repair', 't-000000000000000a');
    expect(tracker.get('repair')?.status).toBe('running');
    await tracker.end('repair', 't-000000000000000b');
    expect(tracker.get('repair')?.status).toBe('idle');
  });

  it('stale information is not presented as current; it is never persisted (D11)', async () => {
    const { tracker, store, advance } = await setup();
    await tracker.register(['scout']);
    await tracker.set('scout', 'idle');
    advance(61_000);
    expect(tracker.get('scout')?.status).toBe('stale');
    expect(tracker.isAvailable('scout')).toBe(false);
    expect(store.states.get(RUN_ID)?.agents.scout?.status).toBe('idle');
    await tracker.touch();
    expect(tracker.get('scout')?.status).toBe('idle');
  });

  it('rejects illegal agent transitions and unregistered agents', async () => {
    const { tracker } = await setup();
    await tracker.register(['planner']);
    await expect(tracker.set('planner', 'running')).rejects.toThrow(/ILLEGAL_TRANSITION/);
    await expect(tracker.set('reporter', 'idle')).rejects.toThrow(/AGENT_UNAVAILABLE/);
    expect(tracker.isAvailable('planner')).toBe(false); // still initialising
  });
});
