import type { RunId, TaskId } from '../contracts/common.js';
import type { Task, TaskState } from '../contracts/tasks.js';
import type { FileStateStore } from './FileStateStore.js';

export interface DedupDecision { taskId: TaskId; action: 'created' | 'linked_existing' | 'skipped_completed'; existingState?: TaskState; existingRunId?: RunId; }
export interface TaskRegistry { upsert(runId: RunId, candidate: Task): Promise<DedupDecision>; }

export interface TaskRegistryDeps {
  store: FileStateStore;
  /** Is the PR still open? Default: trust the persisted ref (open unless proven otherwise). */
  isPullRequestOpen?: (task: Task) => Promise<boolean>;
}

/** F66 — dedup keyed by the deterministic taskId. */
export class FileTaskRegistry implements TaskRegistry {
  constructor(private readonly deps: TaskRegistryDeps) {}

  async upsert(runId: RunId, candidate: Task): Promise<DedupDecision> {
    const { store } = this.deps;
    const loaded = await store.load(runId);
    if (!loaded.ok) throw new Error(loaded.error.message);
    const existing = loaded.value.tasks[candidate.taskId];
    if (existing) {
      const d: DedupDecision = { taskId: candidate.taskId, action: 'linked_existing', existingState: existing.state };
      await store.appendEvent({ runId, type: 'task.deduplicated', taskId: candidate.taskId, status: 'info', data: { issueId: candidate.issueId, action: d.action, existingState: existing.state } });
      return d;
    }
    for (const r of await store.listRuns()) {
      if (r.runId === runId) continue;
      const other = await store.load(r.runId);
      const t = other.ok ? other.value.tasks[candidate.taskId] : undefined;
      if (t && t.state === 'accepted' && t.pullRequest && (await (this.deps.isPullRequestOpen?.(t) ?? Promise.resolve(true)))) {
        const d: DedupDecision = { taskId: candidate.taskId, action: 'skipped_completed', existingState: t.state, existingRunId: r.runId };
        await store.appendEvent({ runId, type: 'task.deduplicated', taskId: candidate.taskId, status: 'info', data: { issueId: candidate.issueId, action: d.action, existingRunId: r.runId, pr: t.pullRequest.number } });
        return d;
      }
    }
    await store.update(runId, (s) => { s.tasks[candidate.taskId] = { ...candidate, runId }; });
    await store.appendEvent({ runId, type: 'task.created', taskId: candidate.taskId, status: 'info', data: { issueId: candidate.issueId, action: 'created' } });
    return { taskId: candidate.taskId, action: 'created' };
  }
}
