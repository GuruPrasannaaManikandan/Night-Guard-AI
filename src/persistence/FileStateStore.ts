import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { ulid } from 'ulid';
import { err, ngError, NightGuardException, ok, type Result, type RunId, type TaskId } from '../contracts/common.js';
import type { ExecutionEvent, NewEvent } from '../contracts/events.js';
import type { MaintenanceSession, SessionState } from '../contracts/orchestration.js';
import {
  STATE_SCHEMA_VERSION, type AttemptRecord, type Checkpoint, type RunState, type StateStore,
} from '../contracts/persistence.js';
import { RunStateSchema } from '../contracts/schemas.js';
import { TERMINAL_TASK_STATES } from '../contracts/tasks.js';
import { atomicWrite } from './atomicWrite.js';
import { appendJsonl, readJsonl, repairTail } from './jsonl.js';
import { KeyedMutex } from './lock.js';

const COMPONENT = 'persistence/FileStateStore';
type RunIndexEntry = { runId: RunId; state: SessionState; startedAt: string; updatedAt: string };

export interface FileStateStoreOptions {
  runsDir: string;
  /** Omega store refs to embed in checkpoints (Prasannaa supplies). */
  omegaRefs?: (runId: RunId) => Promise<Checkpoint['omegaRefs']>;
  /** Sink for non-fatal warnings (e.g. truncated event tail). */
  warn?: (msg: string, details?: Record<string, unknown>) => void;
}

export const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');

/** F63/F64/F70 — file-backed StateStore. One instance per process. */
export class FileStateStore implements StateStore {
  private readonly mutex = new KeyedMutex();
  private readonly cache = new Map<RunId, RunState>();
  private readonly eventSeq = new Map<RunId, number>();
  private readonly checkpointSeq = new Map<RunId, number>();

  constructor(private readonly opts: FileStateStoreOptions) {}

  runDir(runId: RunId) { return path.join(this.opts.runsDir, runId); }
  private statePath(runId: RunId) { return path.join(this.runDir(runId), 'state.json'); }
  private eventsPath(runId: RunId) { return path.join(this.runDir(runId), 'events.jsonl'); }
  private historyPath(runId: RunId) { return path.join(this.runDir(runId), 'history.jsonl'); }
  checkpointsDir(runId: RunId) { return path.join(this.runDir(runId), 'checkpoints'); }
  private indexPath() { return path.join(this.opts.runsDir, 'index.json'); }

  async createRun(session: MaintenanceSession): Promise<RunState> {
    return this.mutex.run(session.runId, async () => {
      try {
        await fs.access(this.statePath(session.runId));
        throw new NightGuardException(ngError('ILLEGAL_STATE', 'state', `run ${session.runId} already exists`,
          { component: COMPONENT, operation: 'createRun', runId: session.runId }));
      } catch (e) { if (e instanceof NightGuardException) throw e; }
      const now = new Date().toISOString();
      const state: RunState = {
        schemaVersion: STATE_SCHEMA_VERSION, session, workflows: [], tasks: {}, agents: {},
        plans: {}, issues: {}, verifications: {}, recoveries: [], lastCheckpointSeq: 0, updatedAt: now,
      };
      await fs.mkdir(this.checkpointsDir(session.runId), { recursive: true });
      await atomicWrite(this.statePath(session.runId), JSON.stringify(state, null, 2));
      this.cache.set(session.runId, state);
      this.eventSeq.set(session.runId, 0);
      this.checkpointSeq.set(session.runId, 0);
      await this.updateIndex(state);
      return structuredClone(state);
    });
  }

  async load(runId: RunId): Promise<Result<RunState>> {
    const r = await this.readStateFile(this.statePath(runId), runId);
    if (!r.ok) return r;
    this.cache.set(runId, r.value);
    await this.initCounters(runId);
    return ok(structuredClone(r.value));
  }

  /** Parses and validates a state file (state.json or a checkpoint snapshot). Never resets silently. */
  async readStateFile(file: string, runId: RunId): Promise<Result<RunState>> {
    let text: string;
    try { text = await fs.readFile(file, 'utf8'); } catch (e: any) {
      if (e?.code === 'ENOENT') {
        return err(ngError('RUN_NOT_FOUND', 'state', `no state file at ${file}`, { component: COMPONENT, operation: 'load', runId }));
      }
      throw e;
    }
    let raw: unknown;
    try { raw = JSON.parse(text); } catch (e: any) {
      return err(ngError('STATE_CORRUPT', 'state', `invalid JSON in ${file}: ${e.message}`,
        { component: COMPONENT, operation: 'load', runId, details: { file } }));
    }
    const version = (raw as { schemaVersion?: unknown })?.schemaVersion;
    if (version !== STATE_SCHEMA_VERSION) {
      return err(ngError('STATE_INCOMPATIBLE', 'state',
        `${file} has schemaVersion ${String(version)}, this build supports ${STATE_SCHEMA_VERSION}`,
        { component: COMPONENT, operation: 'load', runId, details: { file, found: version, expected: STATE_SCHEMA_VERSION } }));
    }
    const parsed = RunStateSchema.safeParse(raw);
    if (!parsed.success) {
      return err(ngError('STATE_CORRUPT', 'state', `${file} failed schema validation: ${parsed.error.issues[0]?.message ?? ''}`,
        { component: COMPONENT, operation: 'load', runId, details: { file, issues: parsed.error.issues.slice(0, 5) } }));
    }
    return ok(raw as RunState);
  }

  private async initCounters(runId: RunId) {
    const events = await this.readEventsFile(runId);
    this.eventSeq.set(runId, events.at(-1)?.seq ?? 0);
    const seqs = await this.listCheckpointSeqs(runId);
    this.checkpointSeq.set(runId, Math.max(0, ...seqs));
  }

  private async readEventsFile(runId: RunId): Promise<ExecutionEvent[]> {
    const file = this.eventsPath(runId);
    let r;
    try { r = await readJsonl<ExecutionEvent>(file); } catch (e: any) {
      throw new NightGuardException(ngError('STATE_CORRUPT', 'state', e.message, { component: COMPONENT, operation: 'readEvents', runId, details: { file } }));
    }
    if (r.truncatedTail) {
      this.opts.warn?.(`STATE_CORRUPT: truncated final line discarded in ${file}`, { runId });
      await repairTail(file);
    }
    return r.records;
  }

  private async ensureLoaded(runId: RunId): Promise<RunState> {
    const cached = this.cache.get(runId);
    if (cached) return cached;
    const r = await this.load(runId);
    if (!r.ok) throw new NightGuardException(r.error);
    return this.cache.get(runId)!;
  }

  async update(runId: RunId, mutate: (s: RunState) => void): Promise<RunState> {
    return this.mutex.run(runId, async () => {
      const current = await this.ensureLoaded(runId);
      const next = structuredClone(current);
      mutate(next);
      next.updatedAt = new Date().toISOString();
      const parsed = RunStateSchema.safeParse(next);
      if (!parsed.success) {
        throw new NightGuardException(ngError('STATE_CORRUPT', 'state',
          `refusing to persist invalid state: ${parsed.error.issues[0]?.path.join('.')} ${parsed.error.issues[0]?.message}`,
          { component: COMPONENT, operation: 'update', runId }));
      }
      await atomicWrite(this.statePath(runId), JSON.stringify(next, null, 2));
      this.cache.set(runId, next);
      if (next.session.state !== current.session.state) await this.updateIndex(next);
      return structuredClone(next);
    });
  }

  async appendEvent(e: NewEvent): Promise<ExecutionEvent> {
    return this.mutex.run(`events:${e.runId}`, async () => {
      if (!this.eventSeq.has(e.runId)) await this.ensureLoaded(e.runId);
      const seq = (this.eventSeq.get(e.runId) ?? 0) + 1;
      const event: ExecutionEvent = { ...e, eventId: ulid(), seq, ts: new Date().toISOString() };
      await appendJsonl(this.eventsPath(e.runId), event);
      this.eventSeq.set(e.runId, seq);
      return event;
    });
  }

  async appendHistory(r: AttemptRecord): Promise<void> {
    await this.mutex.run(`history:${r.runId}`, () => appendJsonl(this.historyPath(r.runId), r));
  }

  async listHistory(q: { runId: RunId; taskId?: TaskId }): Promise<AttemptRecord[]> {
    const { records } = await readJsonl<AttemptRecord>(this.historyPath(q.runId));
    return q.taskId ? records.filter((r) => r.taskId === q.taskId) : records;
  }

  async *readEvents(runId: RunId, opts?: { afterSeq?: number }): AsyncIterable<ExecutionEvent> {
    const after = opts?.afterSeq ?? 0;
    for (const ev of await this.readEventsFile(runId)) if (ev.seq > after) yield ev;
  }

  /**
   * F64 order: state committed → snapshot copy → stateSha256 → checkpoint file (atomic).
   * Emitting `checkpoint.written` is CheckpointService's job.
   */
  async writeCheckpoint(runId: RunId, reason: Checkpoint['reason']): Promise<Result<Checkpoint>> {
    return this.mutex.run(runId, async () => {
      try {
        const current = await this.ensureLoaded(runId);
        if (!this.checkpointSeq.has(runId)) await this.initCounters(runId);
        const seq = (this.checkpointSeq.get(runId) ?? 0) + 1;
        const state = structuredClone(current);
        state.lastCheckpointSeq = seq;
        state.updatedAt = new Date().toISOString();
        const json = JSON.stringify(state, null, 2);
        await atomicWrite(this.statePath(runId), json);
        this.cache.set(runId, state);
        const dir = this.checkpointsDir(runId);
        await atomicWrite(path.join(dir, `${seq}.state.json`), json);
        const tasks = Object.values(state.tasks);
        const cp: Checkpoint = {
          checkpointId: `${runId}#${seq}`, runId, seq, schemaVersion: STATE_SCHEMA_VERSION, reason,
          createdAt: state.updatedAt,
          completedTaskIds: tasks.filter((t) => TERMINAL_TASK_STATES.includes(t.state)).map((t) => t.taskId),
          pendingTaskIds: tasks.filter((t) => !TERMINAL_TASK_STATES.includes(t.state)).map((t) => t.taskId),
          stateSha256: sha256(json),
          lastEventSeq: this.eventSeq.get(runId) ?? 0,
          omegaRefs: (await this.opts.omegaRefs?.(runId)) ?? { durableRunIds: [], subagentSessionIds: [] },
        };
        await atomicWrite(path.join(dir, `${seq}.json`), JSON.stringify(cp, null, 2));
        this.checkpointSeq.set(runId, seq);
        return ok(cp);
      } catch (e: any) {
        if (e instanceof NightGuardException) return err(e.error);
        return err(ngError('CHECKPOINT_WRITE_FAILED', 'state', `checkpoint (${reason}) failed: ${e?.message}`,
          { component: COMPONENT, operation: 'writeCheckpoint', runId, cause: { name: e?.name ?? 'Error', message: e?.message ?? String(e) } }));
      }
    });
  }

  private async listCheckpointSeqs(runId: RunId): Promise<number[]> {
    const names = await fs.readdir(this.checkpointsDir(runId)).catch(() => [] as string[]);
    return names.map((n) => /^(\d+)\.json$/.exec(n)?.[1]).filter((s): s is string => !!s).map(Number).sort((a, b) => a - b);
  }

  /** Latest checkpoint whose file parses and whose snapshot matches its hash. */
  async latestCheckpoint(runId: RunId): Promise<Checkpoint | null> {
    const seqs = await this.listCheckpointSeqs(runId);
    for (const seq of seqs.reverse()) {
      const v = await this.readCheckpoint(runId, seq);
      if (v) return v.checkpoint;
    }
    return null;
  }

  async readCheckpoint(runId: RunId, seq: number): Promise<{ checkpoint: Checkpoint; snapshot: string } | null> {
    const dir = this.checkpointsDir(runId);
    try {
      const cp = JSON.parse(await fs.readFile(path.join(dir, `${seq}.json`), 'utf8')) as Checkpoint;
      const snapshot = await fs.readFile(path.join(dir, `${seq}.state.json`), 'utf8');
      if (sha256(snapshot) !== cp.stateSha256) {
        this.opts.warn?.(`checkpoint ${runId}#${seq} snapshot hash mismatch; skipping`, { runId, seq });
        return null;
      }
      return { checkpoint: cp, snapshot };
    } catch {
      return null;
    }
  }

  async listRuns(): Promise<{ runId: RunId; state: SessionState; startedAt: string }[]> {
    const idx = await this.readIndex();
    return idx.map(({ runId, state, startedAt }) => ({ runId, state, startedAt }));
  }

  private async readIndex(): Promise<RunIndexEntry[]> {
    try { return JSON.parse(await fs.readFile(this.indexPath(), 'utf8')) as RunIndexEntry[]; } catch (e: any) {
      if (e?.code === 'ENOENT') return [];
      throw new NightGuardException(ngError('STATE_CORRUPT', 'state', `invalid ${this.indexPath()}: ${e.message}`, { component: COMPONENT, operation: 'listRuns' }));
    }
  }

  private async updateIndex(s: RunState) {
    await this.mutex.run('__index__', async () => {
      const idx = await this.readIndex();
      const entry: RunIndexEntry = { runId: s.session.runId, state: s.session.state, startedAt: s.session.startedAt, updatedAt: s.updatedAt };
      const i = idx.findIndex((e) => e.runId === entry.runId);
      if (i >= 0) idx[i] = entry; else idx.push(entry);
      await atomicWrite(this.indexPath(), JSON.stringify(idx, null, 2));
    });
  }

  /** F77 contribution: wait for every queued write to hit disk. */
  async flush(): Promise<void> { await this.mutex.drain(); }

  /** Drops in-memory caches (used by tests to simulate a fresh process). */
  forget(runId: RunId) { this.cache.delete(runId); this.eventSeq.delete(runId); this.checkpointSeq.delete(runId); }
}
