import { describe, expect, it } from 'vitest';
import { checkRecovery } from '../../scripts/check-recovery.js';
import type { MiniState } from '../../scripts/check-recovery.js';

const st = (tasks: [string, string, number][]): MiniState => ({
  tasks: Object.fromEntries(tasks.map(([taskId, state, attempt]) => [taskId, { taskId, state, attempt }])),
});
const before = st([
  ['t1', 'accepted', 1],
  ['t2', 'accepted', 1],
  ['t3', 'running', 1],
  ['t4', 'queued', 1],
]);
const after = st([
  ['t1', 'accepted', 1],
  ['t2', 'accepted', 1],
  ['t3', 'accepted', 2],
  ['t4', 'accepted', 1],
]);
const record = { completed: ['t1', 't2'], toResume: [{ taskId: 't3' }], needsHuman: [] };
const events = [
  { seq: 1, type: 'tirion.started', taskId: 't1' },
  { seq: 9, type: 'recovery.started' },
  { seq: 10, type: 'tirion.started', taskId: 't3' },
];

describe('pull-the-plug criteria (doc 03 §9 a, b, d)', () => {
  it('all pass on a clean recovery', () => {
    const r = checkRecovery({
      before,
      after,
      events,
      record,
      reportRecovery: { ...record, completed: ['t2', 't1'] },
    });
    expect(r.map((x) => x.pass)).toEqual([true, true, true]);
  });
  it('(a) fails when an accepted task is re-executed after recovery', () => {
    const r = checkRecovery({
      before,
      after,
      events: [...events, { seq: 11, type: 'tirion.started', taskId: 't2' }],
      record,
      reportRecovery: record,
    });
    expect(r.find((x) => x.id === 'a')).toMatchObject({ pass: false });
  });
  it('(b) fails when the interrupted task kept its old attempt number', () => {
    const r = checkRecovery({
      before,
      after: st([
        ['t1', 'accepted', 1],
        ['t2', 'accepted', 1],
        ['t3', 'accepted', 1],
      ]),
      events,
      record,
      reportRecovery: record,
    });
    expect(r.find((x) => x.id === 'b')?.pass).toBe(false);
  });
  it('(d) fails when the report differs from the recovery record, or is missing', () => {
    const diff = checkRecovery({
      before,
      after,
      events,
      record,
      reportRecovery: { ...record, completed: ['t1'] },
    });
    expect(diff.find((x) => x.id === 'd')).toMatchObject({ pass: false, detail: 'differs in: completed' });
    const none = checkRecovery({ before, after, events, record, reportRecovery: null });
    expect(none.find((x) => x.id === 'd')?.pass).toBe(false);
  });
  it('fails (a) without a recovery.started event', () => {
    const r = checkRecovery({
      before,
      after,
      events: events.filter((e) => e.type !== 'recovery.started'),
      record,
      reportRecovery: record,
    });
    expect(r.find((x) => x.id === 'a')?.pass).toBe(false);
  });
});
