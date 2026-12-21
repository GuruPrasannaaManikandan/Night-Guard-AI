import { describe, expect, it } from 'vitest';
import { DefaultEventBus } from '../../src/orchestration/EventBus.js';
import { ExecutionEventSchema } from '../../src/contracts/schemas.js';
import { makeError } from '../../src/core/errors.js';
import { MemoryStateStore } from '../fakes/MemoryStateStore.js';
import { REDACTOR, RUN_ID } from '../fakes/fixtures.js';

const TOKEN = 'ghp_' + 'A'.repeat(30);

describe('EventBus (D9)', () => {
  it('assigns eventId/ts, gets seq from the store, validates against the contract schema', async () => {
    const store = new MemoryStateStore();
    const bus = new DefaultEventBus({ store, redactor: REDACTOR });
    const a = await bus.emit({ runId: RUN_ID, type: 'session.started', data: { options: {}, baseSha: 'x' } });
    const b = await bus.emit({ runId: RUN_ID, type: 'session.completed', data: { summary: {} } });
    expect([a.seq, b.seq]).toEqual([1, 2]);
    expect(ExecutionEventSchema.safeParse(a).success).toBe(true);
    expect(a.eventId).toHaveLength(26);
  });

  it('redacts secrets in data (nested) and in error messages before persisting', async () => {
    const store = new MemoryStateStore();
    const bus = new DefaultEventBus({ store, redactor: REDACTOR });
    await bus.emit({
      runId: RUN_ID,
      type: 'agent.failed',
      error: makeError('AGENT_RUN_FAILED', `token ${TOKEN} rejected`, 'x', 'y'),
      data: { agentId: 'scout', stage: 'discover', nested: { list: [`Bearer ${TOKEN}`] } },
    });
    const raw = JSON.stringify(store.events);
    expect(raw).not.toContain(TOKEN);
    expect(raw).toContain('[REDACTED]');
  });

  it('a throwing subscriber does not fail the emit; others still receive the event', async () => {
    const store = new MemoryStateStore();
    const errors: unknown[] = [];
    const bus = new DefaultEventBus({ store, redactor: REDACTOR, onSubscriberError: (e) => errors.push(e) });
    const got: string[] = [];
    bus.subscribe(() => {
      throw new Error('sink down');
    });
    const off = bus.subscribe((e) => got.push(e.type));
    await bus.emit({ runId: RUN_ID, type: 'session.started', data: { options: {}, baseSha: 'x' } });
    expect(got).toEqual(['session.started']);
    expect(errors).toHaveLength(1);
    off();
    await bus.emit({ runId: RUN_ID, type: 'session.completed', data: { summary: {} } });
    expect(got).toHaveLength(1);
  });

  it('rejects events without a valid runId or with an unknown type', async () => {
    const bus = new DefaultEventBus({ store: new MemoryStateStore(), redactor: REDACTOR });
    await expect(bus.emit({ runId: 'nope', type: 'session.started', data: {} })).rejects.toThrow(/runId/);
    await expect(bus.emit({ runId: RUN_ID, type: 'made.up' as never, data: {} })).rejects.toThrow(
      /unknown event type/,
    );
  });

  it('a persistence failure propagates (never reported as emitted) and subscribers are not called', async () => {
    const store = new MemoryStateStore();
    store.failAppendEvent = true;
    const bus = new DefaultEventBus({ store, redactor: REDACTOR });
    let called = false;
    bus.subscribe(() => (called = true));
    await expect(bus.emit({ runId: RUN_ID, type: 'session.started', data: {} })).rejects.toThrow(
      /appendEvent/,
    );
    expect(called).toBe(false);
  });
});
