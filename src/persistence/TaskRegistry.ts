/**
 * F66 — task dedup keyed by the deterministic taskId (doc 03 §4). Emits `task.created` / `task.deduplicated`
 * (matrix §8): the engine does not emit them.
 *
 * Across runs the issue counts too: the taskId contains the base SHA, so an issue gets a new one as soon as
 * the default branch moves, and would get a second pull request every night until the first is merged.
 */
import type { RunId, TaskId } from '../contracts/common.js';
import type { EventBus } from '../contracts/events.js';
import type { StateStore } from '../contracts/persistence.js';
import type { Task, TaskState } from '../contracts/tasks.js';

export interface DedupDecision {
  taskId: TaskId;
  action: 'created' | 'linked_existing' | 'skipped_completed';
  existingState?: TaskState;
}
export interface TaskRegistry {
  upsert(runId: RunId, candidate: Task): Promise<DedupDecision>;
}

export interface TaskRegistryDeps {
  store: Pick<StateStore, 'load' | 'update' | 'listRuns'>;
  bus: Pick<EventBus, 'emit'>;
  /** Is the PR still open? Default: trust the persisted ref. Wire to GitHubAdapter for a live check. */
  isPullRequestOpen?: (task: Task) => Promise<boolean>;
}

interface EarlierTask {
  runId: RunId;
  repositoryId: string;
  task: Task;
  pr: number;
}

export class FileTaskRegistry implements TaskRegistry {
  /** Read once per run: earlier runs of the repository cannot change while the run holds its lock. */
  private readonly earlier = new Map<RunId, Promise<EarlierTask[]>>();
  constructor(private readonly d: TaskRegistryDeps) {}

  /** Accepted tasks with a pull request from the other runs in the runs directory. */
  private async publishedBefore(runId: RunId): Promise<EarlierTask[]> {
    const found: EarlierTask[] = [];
    for (const r of await this.d.store.listRuns()) {
      if (r.runId === runId) continue;
      const other = await this.d.store.load(r.runId);
      if (!other.ok) continue; // an unreadable old run must not stop this one
      const { repositoryId } = other.value.session;
      for (const task of Object.values(other.value.tasks))
        if (task.state === 'accepted' && task.pullRequest)
          found.push({ runId: r.runId, repositoryId, task, pr: task.pullRequest.number });
    }
    return found;
  }

  async upsert(runId: RunId, candidate: Task): Promise<DedupDecision> {
    const loaded = await this.d.store.load(runId);
    if (!loaded.ok) throw new Error(loaded.error.message);
    const existing = loaded.value.tasks[candidate.taskId];
    if (existing) {
      await this.emit(runId, candidate, 'task.deduplicated', 'linked_existing', {
        existingState: existing.state,
      });
      return { taskId: candidate.taskId, action: 'linked_existing', existingState: existing.state };
    }
    const { repositoryId } = loaded.value.session;
    if (!this.earlier.has(runId)) this.earlier.set(runId, this.publishedBefore(runId));
    for (const e of (await this.earlier.get(runId)) ?? []) {
      const same =
        e.task.taskId === candidate.taskId ||
        (e.repositoryId === repositoryId &&
          e.task.kind === candidate.kind &&
          e.task.issueId === candidate.issueId);
      if (same && (await (this.d.isPullRequestOpen?.(e.task) ?? true))) {
        await this.emit(runId, candidate, 'task.deduplicated', 'skipped_completed', {
          existingRunId: e.runId,
          pr: e.pr,
        });
        return { taskId: candidate.taskId, action: 'skipped_completed', existingState: e.task.state };
      }
    }
    await this.d.store.update(runId, (s) => {
      s.tasks[candidate.taskId] = { ...candidate, runId };
    });
    await this.emit(runId, candidate, 'task.created', 'created', {});
    return { taskId: candidate.taskId, action: 'created' };
  }

  private async emit(
    runId: RunId,
    t: Task,
    type: 'task.created' | 'task.deduplicated',
    action: DedupDecision['action'],
    extra: Record<string, unknown>,
  ): Promise<void> {
    await this.d.bus.emit({
      runId,
      type,
      taskId: t.taskId,
      status: 'info',
      data: { issueId: t.issueId, action, ...extra },
    });
  }
}
