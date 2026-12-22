/**
 * TEST-ONLY fake of Deeraj's StateStore (INTEGRATION_MATRIX §7.8). Not shipped (lives under tests/), not a
 * persistence implementation: it keeps state in memory and lets tests inject failures.
 */
import type { Checkpoint, CheckpointReason, RunState, StateStore } from '../../src/contracts/persistence.js';
import { STATE_SCHEMA_VERSION } from '../../src/contracts/persistence.js';
import type { ExecutionEvent } from '../../src/contracts/events.js';
import type { AttemptRecord } from '../../src/contracts/persistence.js';
import type { MaintenanceSession } from '../../src/contracts/orchestration.js';
import type { Result, RunId, TaskId } from '../../src/contracts/common.js';
import type { Task } from '../../src/contracts/tasks.js';
import { makeError } from '../../src/core/errors.js';

export class MemoryStateStore implements StateStore {
  readonly states = new Map<RunId, RunState>();
  readonly events: ExecutionEvent[] = [];
  readonly history: AttemptRecord[] = [];
  readonly checkpoints: Checkpoint[] = [];
  readonly artifacts = new Map<string, unknown>();
  failCheckpoint = false;
  failArtifact = false;
  failAppendEvent = false;
  failUpdate = false;
  flushed = 0;
  private chain: Promise<unknown> = Promise.resolve();
  private seq = new Map<RunId, number>();

  async createRun(session: MaintenanceSession): Promise<RunState> {
    const state: RunState = {
      schemaVersion: STATE_SCHEMA_VERSION,
      session: structuredClone(session),
      workflows: [],
      tasks: {},
      agents: {} as RunState['agents'],
      plans: {},
      issues: {},
      discoveries: {},
      lastCheckpointSeq: 0,
      updatedAt: new Date().toISOString(),
    };
    this.states.set(session.runId, state);
    return structuredClone(state);
  }

  async load(runId: RunId): Promise<Result<RunState>> {
    const s = this.states.get(runId);
    if (!s) return { ok: false, error: makeError('RUN_NOT_FOUND', `no run ${runId}`, 'tests/fake', 'load') };
    return { ok: true, value: structuredClone(s) };
  }

  update(runId: RunId, mutate: (s: RunState) => void): Promise<RunState> {
    const run = async (): Promise<RunState> => {
      if (this.failUpdate) throw new Error('injected update failure');
      const cur = this.states.get(runId);
      if (!cur) throw new Error(`no run ${runId}`);
      const draft = structuredClone(cur);
      mutate(draft); // a throw aborts the write: nothing partial is kept
      draft.updatedAt = new Date().toISOString();
      this.states.set(runId, draft);
      return structuredClone(draft);
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => undefined);
    return p;
  }

  async appendEvent(e: ExecutionEvent): Promise<ExecutionEvent> {
    if (this.failAppendEvent) throw new Error('injected appendEvent failure');
    const next = (this.seq.get(e.runId) ?? 0) + 1;
    this.seq.set(e.runId, next);
    const stored = { ...structuredClone(e), seq: next };
    this.events.push(stored);
    return stored;
  }

  async appendHistory(r: AttemptRecord): Promise<void> {
    this.history.push(structuredClone(r));
  }

  async writeCheckpoint(runId: RunId, reason: CheckpointReason): Promise<Result<Checkpoint>> {
    if (this.failCheckpoint) {
      return {
        ok: false,
        error: makeError('CHECKPOINT_WRITE_FAILED', 'injected', 'tests/fake', 'writeCheckpoint'),
      };
    }
    const s = this.states.get(runId);
    const seq = this.checkpoints.filter((c) => c.runId === runId).length + 1;
    const tasks = Object.values(s?.tasks ?? {}) as Task[];
    const cp: Checkpoint = {
      checkpointId: `${runId}#${seq}`,
      runId,
      seq,
      schemaVersion: STATE_SCHEMA_VERSION,
      reason,
      createdAt: new Date().toISOString(),
      completedTaskIds: tasks
        .filter((t) => ['accepted', 'failed', 'skipped', 'cancelled'].includes(t.state))
        .map((t) => t.taskId),
      pendingTaskIds: tasks
        .filter((t) => !['accepted', 'failed', 'skipped', 'cancelled'].includes(t.state))
        .map((t) => t.taskId),
      stateSha256: 'fake',
      omegaRefs: { durableRunIds: [], subagentSessionIds: [] },
    };
    this.checkpoints.push(cp);
    if (s) s.lastCheckpointSeq = seq;
    return { ok: true, value: cp };
  }

  async latestCheckpoint(runId: RunId): Promise<Checkpoint | null> {
    return [...this.checkpoints].reverse().find((c) => c.runId === runId) ?? null;
  }

  async listRuns() {
    return [...this.states.values()].map((s) => ({
      runId: s.session.runId,
      state: s.session.state,
      startedAt: s.session.startedAt,
    }));
  }

  async listHistory(q: { runId: RunId; taskId?: TaskId }): Promise<AttemptRecord[]> {
    return this.history.filter((h) => h.runId === q.runId && (!q.taskId || h.taskId === q.taskId));
  }

  async *readEvents(runId: RunId, opts?: { afterSeq?: number }): AsyncIterable<ExecutionEvent> {
    for (const e of this.events) if (e.runId === runId && e.seq > (opts?.afterSeq ?? 0)) yield e;
  }

  async writeArtifact(runId: RunId, relPath: string, data: unknown): Promise<Result<string>> {
    if (this.failArtifact) {
      return {
        ok: false,
        error: makeError(
          'CHECKPOINT_WRITE_FAILED',
          'injected artifact failure',
          'tests/fake',
          'writeArtifact',
        ),
      };
    }
    const path = `runs/${runId}/${relPath}`;
    this.artifacts.set(path, structuredClone(data));
    return { ok: true, value: path };
  }

  async flush(): Promise<void> {
    this.flushed++;
  }

  eventsOf(type: ExecutionEvent['type']): ExecutionEvent[] {
    return this.events.filter((e) => e.type === type);
  }
}
