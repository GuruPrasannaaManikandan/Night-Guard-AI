/**
 * TaskGraph — F45 Task Dependency Management (doc 01 §4.5).
 * - Holds `dependsOn` edges; adds automatic `same_file` edges (lower rank first, requiredState 'terminal').
 * - Detects cycles (iterative DFS) → TASK_DEPENDENCY_CYCLE, graph unchanged.
 * - ready(): queued tasks whose prerequisites are satisfied.
 * - onTerminal(): dependents that must be skipped (reason DEPENDENCY_FAILED) when an `accepted`-requiring
 *   prerequisite ends in any other terminal state; propagates transitively.
 */
import type { Result, TaskId } from '../../contracts/common.js';
import type { RepairPlan } from '../../contracts/maintenance.js';
import type { Task, TaskDependency, TaskState } from '../../contracts/tasks.js';
import { NightGuardFailure, fail, makeError, ok } from '../errors.js';
import { isTerminal } from './TaskStateMachine.js';

type Node = Pick<Task, 'taskId' | 'dependsOn'>;

export class TaskGraph {
  private readonly deps = new Map<TaskId, TaskDependency[]>();

  /** Adds tasks atomically: on a cycle nothing is added. */
  add(tasks: readonly Node[]): Result<void> {
    const next = new Map(this.deps);
    for (const t of tasks) {
      const merged = new Map<TaskId, TaskDependency>();
      for (const d of [...(next.get(t.taskId) ?? []), ...t.dependsOn]) merged.set(d.taskId, d);
      next.set(t.taskId, [...merged.values()]);
    }
    const cycle = findCycle(next);
    if (cycle) {
      return fail(
        makeError(
          'TASK_DEPENDENCY_CYCLE',
          `dependency cycle: ${cycle.join(' → ')}`,
          'core/tasks/TaskGraph',
          'add',
          {
            details: { cycle },
          },
        ),
      );
    }
    this.deps.clear();
    for (const [k, v] of next) this.deps.set(k, v);
    return ok(undefined);
  }

  has(taskId: TaskId): boolean {
    return this.deps.has(taskId);
  }

  dependenciesOf(taskId: TaskId): readonly TaskDependency[] {
    return this.deps.get(taskId) ?? [];
  }

  /** Prerequisites of `taskId` that are not yet satisfied (unknown prerequisites count as unsatisfied). */
  blockedBy(taskId: TaskId, states: Readonly<Record<TaskId, TaskState>> = {}): TaskId[] {
    return this.dependenciesOf(taskId)
      .filter((d) => !satisfied(d, states[d.taskId]))
      .map((d) => d.taskId);
  }

  /**
   * F43 guarded assertion: throws ILLEGAL_STATE when `taskId` is not queued or has an unsatisfied
   * prerequisite. The engine calls it right before starting a task, so a scheduling bug fails loudly
   * instead of running a repair on top of an unfinished one.
   */
  assertReady(taskId: TaskId, states: Readonly<Record<TaskId, TaskState>>): void {
    const blocked = this.blockedBy(taskId, states);
    if (states[taskId] !== 'queued' || blocked.length > 0) {
      throw new NightGuardFailure(
        makeError(
          'ILLEGAL_STATE',
          `task ${taskId} cannot start: state ${String(states[taskId])}, unmet dependencies [${blocked.join(', ')}]`,
          'core/TaskGraph',
          'assertReady',
          { taskId, details: { blockedBy: blocked, state: states[taskId] ?? null } },
        ),
      );
    }
  }

  /** Queued tasks whose every prerequisite is satisfied, in insertion order. */
  ready(states: Readonly<Record<TaskId, TaskState>>): TaskId[] {
    const out: TaskId[] = [];
    for (const id of this.deps.keys()) {
      if (states[id] === 'queued' && this.blockedBy(id, states).length === 0) out.push(id);
    }
    return out;
  }

  /**
   * Called when `taskId` reached terminal `state`. Returns the dependents (transitively) that can never run
   * safely and must be skipped with reason DEPENDENCY_FAILED.
   */
  onTerminal(taskId: TaskId, state: TaskState): TaskId[] {
    if (!isTerminal(state) || state === 'accepted') return [];
    // A task that requires `accepted` of a prerequisite that ended otherwise can never run safely; it is
    // skipped, which in turn dooms its own `accepted`-requiring dependents. `terminal` requirements are
    // ordering only (same_file) and stay runnable.
    const doomed = new Set<TaskId>();
    const queue: TaskId[] = [taskId];
    while (queue.length > 0) {
      const failed = queue.shift() as TaskId;
      for (const [id, deps] of this.deps) {
        if (id === taskId || doomed.has(id)) continue;
        if (deps.some((d) => d.taskId === failed && d.requiredState === 'accepted')) {
          doomed.add(id);
          queue.push(id);
        }
      }
    }
    return [...doomed];
  }

  /**
   * Automatic `same_file` edges: when two plans share a file, the higher-rank (later) task depends on the
   * lower-rank one with requiredState 'terminal' (it then runs on a fresh base). Returns updated copies.
   */
  static withSameFileDependencies<T extends Node>(
    tasks: readonly T[],
    plans: Readonly<Record<TaskId, Pick<RepairPlan, 'files'>>>,
    rankOf: (taskId: TaskId) => number,
  ): T[] {
    const ordered = [...tasks].sort((a, b) => rankOf(a.taskId) - rankOf(b.taskId));
    const result = new Map<TaskId, T>(tasks.map((t) => [t.taskId, { ...t, dependsOn: [...t.dependsOn] }]));
    for (let i = 0; i < ordered.length; i++) {
      for (let j = i + 1; j < ordered.length; j++) {
        const first = ordered[i] as T;
        const second = ordered[j] as T;
        const a = new Set(plans[first.taskId]?.files ?? []);
        const shares = (plans[second.taskId]?.files ?? []).some((f) => a.has(f));
        const target = result.get(second.taskId) as T;
        if (shares && !target.dependsOn.some((d) => d.taskId === first.taskId)) {
          target.dependsOn.push({ taskId: first.taskId, reason: 'same_file', requiredState: 'terminal' });
        }
      }
    }
    return tasks.map((t) => result.get(t.taskId) as T);
  }
}

function satisfied(dep: TaskDependency, state: TaskState | undefined): boolean {
  if (state === undefined) return false;
  return dep.requiredState === 'accepted' ? state === 'accepted' : isTerminal(state);
}

function findCycle(graph: Map<TaskId, TaskDependency[]>): TaskId[] | null {
  const colour = new Map<TaskId, 0 | 1 | 2>(); // 0 new, 1 on stack, 2 done
  for (const start of graph.keys()) {
    if (colour.get(start)) continue;
    const stack: { id: TaskId; i: number }[] = [{ id: start, i: 0 }];
    const path: TaskId[] = [start];
    colour.set(start, 1);
    while (stack.length > 0) {
      const top = stack[stack.length - 1] as { id: TaskId; i: number };
      const deps = graph.get(top.id) ?? [];
      if (top.i >= deps.length) {
        colour.set(top.id, 2);
        stack.pop();
        path.pop();
        continue;
      }
      const next = (deps[top.i++] as TaskDependency).taskId;
      const c = colour.get(next) ?? 0;
      if (c === 1) return [...path.slice(path.indexOf(next)), next];
      if (c === 0 && graph.has(next)) {
        colour.set(next, 1);
        stack.push({ id: next, i: 0 });
        path.push(next);
      }
    }
  }
  return null;
}
