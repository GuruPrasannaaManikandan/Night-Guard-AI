/** F73 with a fake clock: "Run scheduled 2 minutes ahead starts within ±5 s" (INTEGRATION_MATRIX §13). */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Scheduler, parseStartAt } from '../../src/runtime/Scheduler.js';
import { RUN_ID, harness } from '../fakes/fixtures.js';

afterEach(() => vi.useRealTimers());

describe('F73 Scheduled Execution (fake clock)', () => {
  it('a start 2 minutes ahead resolves at 120 s (within ±5 s), not before', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-22T01:00:00Z') });
    const h = await harness();
    const at = parseStartAt('2026-12-22T01:02:00Z');
    expect(at.ok).toBe(true);
    if (!at.ok) return;
    let startedAt: number | null = null;
    const t0 = Date.now();
    const p = new Scheduler({ bus: h.bus }).waitUntil(RUN_ID, at.value).then(() => (startedAt = Date.now()));
    await vi.advanceTimersByTimeAsync(115_000);
    expect(startedAt).toBeNull(); // 5 s early: still waiting
    await vi.advanceTimersByTimeAsync(10_000);
    await p;
    expect((startedAt as unknown as number) - t0).toBeGreaterThanOrEqual(120_000);
    expect(Math.abs((startedAt as unknown as number) - t0 - 120_000)).toBeLessThanOrEqual(5_000);
    expect(h.store.eventsOf('session.scheduled')[0]?.data.startAt).toBe('2026-12-22T01:02:00.000Z');
  });

  it('a forward clock jump (laptop slept) is noticed within one wait chunk (≤ 60 s), no over-sleeping', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-22T01:00:00Z') });
    const h = await harness();
    const base = Date.now();
    let skew = 0;
    const at = new Date(base + 30 * 60_000); // 30 minutes ahead
    let done = false;
    const p = new Scheduler({ bus: h.bus, now: () => Date.now() + skew })
      .waitUntil(RUN_ID, at)
      .then(() => (done = true));
    await vi.advanceTimersByTimeAsync(1_000);
    skew = 40 * 60_000; // the wall clock jumped past the start time
    await vi.advanceTimersByTimeAsync(60_000);
    await p;
    expect(done).toBe(true);
  });

  it('a start in the past is CONFIG_INVALID (the CLI exits before creating a session)', () => {
    vi.useFakeTimers({ now: new Date('2026-12-22T01:00:00Z') });
    const r = parseStartAt('2026-12-22T00:59:00Z');
    expect(!r.ok && r.error.code).toBe('CONFIG_INVALID');
  });
});
