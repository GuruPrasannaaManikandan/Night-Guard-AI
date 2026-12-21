import { describe, expect, it } from 'vitest';
import type { TaskState } from '../../src/contracts/tasks.js';
import { TaskGraph } from '../../src/core/tasks/TaskGraph.js';
import { task } from '../fakes/fixtures.js';

const A = task('A');
const B = task('B', {}, [{ taskId: A.taskId, reason: 'explicit', requiredState: 'accepted' }]);
const C = task('C', {}, [{ taskId: B.taskId, reason: 'explicit', requiredState: 'accepted' }]);
const D = task('D');

describe('TaskGraph (F45)', () => {
  it('chain: dependents stay blocked until prerequisites are satisfied', () => {
    const g = new TaskGraph();
    expect(g.add([A, B, C]).ok).toBe(true);
    const s: Record<string, TaskState> = { [A.taskId]: 'queued', [B.taskId]: 'queued', [C.taskId]: 'queued' };
    expect(g.ready(s)).toEqual([A.taskId]);
    expect(g.blockedBy(B.taskId, s)).toEqual([A.taskId]);
    s[A.taskId] = 'accepted';
    expect(g.ready(s)).toEqual([B.taskId]);
    s[B.taskId] = 'running';
    expect(g.ready(s)).toEqual([]);
    s[B.taskId] = 'accepted';
    expect(g.ready(s)).toEqual([C.taskId]);
  });

  it('independent tasks are all ready at once', () => {
    const g = new TaskGraph();
    g.add([A, D]);
    expect(g.ready({ [A.taskId]: 'queued', [D.taskId]: 'queued' })).toEqual([A.taskId, D.taskId]);
  });

  it('failed predecessor: accepted-requiring dependents are skipped transitively', () => {
    const g = new TaskGraph();
    g.add([A, B, C, D]);
    expect(g.onTerminal(A.taskId, 'failed').sort()).toEqual([B.taskId, C.taskId].sort());
    expect(g.onTerminal(A.taskId, 'accepted')).toEqual([]);
    expect(g.onTerminal(A.taskId, 'running')).toEqual([]);
  });

  it('terminal-requiring (same_file) dependents run after any terminal state and are not skipped', () => {
    const E = task('E', {}, [{ taskId: A.taskId, reason: 'same_file', requiredState: 'terminal' }]);
    const g = new TaskGraph();
    g.add([A, E]);
    expect(g.onTerminal(A.taskId, 'failed')).toEqual([]);
    expect(g.ready({ [A.taskId]: 'failed', [E.taskId]: 'queued' })).toEqual([E.taskId]);
    expect(g.ready({ [A.taskId]: 'running', [E.taskId]: 'queued' })).toEqual([]);
  });

  it('cycle is detected with TASK_DEPENDENCY_CYCLE and the graph is unchanged', () => {
    const g = new TaskGraph();
    g.add([A]);
    const X = task('X', {}, [{ taskId: task('Y').taskId, reason: 'explicit', requiredState: 'accepted' }]);
    const Y = task('Y', {}, [{ taskId: X.taskId, reason: 'explicit', requiredState: 'accepted' }]);
    const r = g.add([X, Y]);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('TASK_DEPENDENCY_CYCLE');
      expect(r.error.details?.cycle).toEqual(expect.arrayContaining([X.taskId, Y.taskId]));
    }
    expect(g.has(X.taskId)).toBe(false);
    expect(g.has(A.taskId)).toBe(true);
  });

  it('self-dependency is a cycle', () => {
    const S = task('S');
    S.dependsOn = [{ taskId: S.taskId, reason: 'explicit', requiredState: 'accepted' }];
    expect(new TaskGraph().add([S]).ok).toBe(false);
  });

  it('unknown prerequisite keeps the dependent blocked', () => {
    const Z = task('Z', {}, [
      { taskId: 't-ffffffffffffffff', reason: 'explicit', requiredState: 'terminal' },
    ]);
    const g = new TaskGraph();
    g.add([Z]);
    expect(g.ready({ [Z.taskId]: 'queued' })).toEqual([]);
  });

  it('adds same_file edges from lower rank to higher rank', () => {
    const P1 = task('P1');
    const P2 = task('P2');
    const P3 = task('P3');
    const rank: Record<string, number> = { [P1.taskId]: 1, [P2.taskId]: 2, [P3.taskId]: 3 };
    const out = TaskGraph.withSameFileDependencies(
      [P2, P1, P3],
      {
        [P1.taskId]: { files: ['a.ts'] },
        [P2.taskId]: { files: ['b.ts', 'a.ts'] },
        [P3.taskId]: { files: ['c.ts'] },
      },
      (id) => rank[id] ?? 99,
    );
    const p2 = out.find((t) => t.taskId === P2.taskId);
    expect(p2?.dependsOn).toEqual([{ taskId: P1.taskId, reason: 'same_file', requiredState: 'terminal' }]);
    expect(out.find((t) => t.taskId === P1.taskId)?.dependsOn).toEqual([]);
    expect(out.find((t) => t.taskId === P3.taskId)?.dependsOn).toEqual([]);
  });
});

describe('F43 TaskGraph.assertReady (guarded assertion)', () => {
  it('throws ILLEGAL_STATE for unmet dependencies or a task that is not queued; passes a ready task', () => {
    const g = new TaskGraph();
    g.add([A, B]);
    const s: Record<string, TaskState> = { [A.taskId]: 'running', [B.taskId]: 'queued' };
    expect(() => g.assertReady(B.taskId, s)).toThrow(/ILLEGAL_STATE.*unmet dependencies \[t-/);
    expect(() => g.assertReady(A.taskId, s)).toThrow(/state running/);
    s[A.taskId] = 'accepted';
    expect(() => g.assertReady(B.taskId, s)).not.toThrow();
  });
});
