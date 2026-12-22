/**
 * FileStateStore — doc 03 §3, F63/F64/F70. The concrete StateStore (INTEGRATION_MATRIX §7.8).
 *
 * Layout under <runsDir>/<runId>/: state.json (atomic), events.jsonl, history.jsonl,
 * checkpoints/<seq>.json + <seq>.state.json, artifacts (writeArtifact), plus <runsDir>/index.json.
 *
 * Checkpoint files carry an extra `lastEventSeq` (not in the shared Checkpoint type) so recovery can replay
 * "events after the checkpoint" (doc 03 §5 step 1). Readers that only know Checkpoint ignore it.
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { ulid } from 'ulid';
import type { Result, RunId, TaskId } from '../contracts/common.js';
import type { EventBus, ExecutionEvent, EventInput } from '../contracts/events.js';
import type { MaintenanceSession, SessionState } from '../contracts/orchestration.js';
import type {
  AttemptRecord,
  Checkpoint,
  CheckpointReason,
  RunState,
  StateStore,
} from '../contracts/persistence.js';
import { STATE_SCHEMA_VERSION } from '../contracts/persistence.js';
import { TERMINAL_TASK_STATES } from '../contracts/tasks.js';
import { fail, makeError, NightGuardFailure, ok } from '../core/errors.js';
import { atomicWrite } from './atomicWrite.js';
import { appendJsonl, readJsonl, repairTail } from './jsonl.js';
import { KeyedMutex } from './lock.js';
import { RunStateSchema } from './schemas.js';

const C = 'persistence/FileStateStore';
type RunIndexEntry = { runId: RunId; state: SessionState; startedAt: string; updatedAt: string };
export type StoredCheckpoint = Checkpoint & { lastEventSeq: number };

export interface FileStateStoreOptions {
  runsDir: string;
  /** Omega store refs to embed in checkpoints (orchestration supplies them). */
  omegaRefs?: (runId: RunId) => Promise<Checkpoint['omegaRefs']>;
  /** Sink for non-fatal warnings (e.g. truncated event tail). */
  warn?: (msg: string, details?: Record<string, unknown>) => void;
}

export const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const errCode = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | undefined)?.code;

/** Use ONE instance per process: per-run writes are serialised and cached inside the instance. */
export class FileStateStore implements StateStore {
  private readonly mutex = new KeyedMutex();
  private readonly cache = new Map<RunId, RunState>();
  private readonly eventSeq = new Map<RunId, number>();
  private readonly checkpointSeq = new Map<RunId, number>();
  /** Log files whose tail this process has already repaired (done once, before its first append). */
  private readonly tailReady = new Set<string>();

  private bus: Pick<EventBus, 'emit'> | null = null;

  constructor(private readonly opts: FileStateStoreOptions) {}

  /**
   * The EventBus is built on top of this store (bus -> appendEvent), so it is attached after construction.
   * Once attached, the store's own events (checkpoint.*) go through it: validation, redaction, live logs.
   */
  attachBus(bus: Pick<EventBus, 'emit'>): void {
    this.bus = bus;
  }

  private emit(e: EventInput): Promise<unknown> {
    return this.bus ? this.bus.emit(e) : this.appendEvent(e);
  }

  get runsDir(): string {
    return this.opts.runsDir;
  }
  runDir(runId: RunId): string {
    return path.join(this.opts.runsDir, runId);
  }
  checkpointsDir(runId: RunId): string {
    return path.join(this.runDir(runId), 'checkpoints');
  }
  private statePath(runId: RunId) {
    return path.join(this.runDir(runId), 'state.json');
  }
  private eventsPath(runId: RunId) {
    return path.join(this.runDir(runId), 'events.jsonl');
  }
  private historyPath(runId: RunId) {
    return path.join(this.runDir(runId), 'history.jsonl');
  }
  private indexPath() {
    return path.join(this.opts.runsDir, 'index.json');
  }

  async createRun(session: MaintenanceSession): Promise<RunState> {
    return this.mutex.run(session.runId, async () => {
      const exists = await fs.access(this.statePath(session.runId)).then(
        () => true,
        () => false,
      );
      if (exists) {
        throw new NightGuardFailure(
          makeError('ILLEGAL_STATE', `run ${session.runId} already exists`, C, 'createRun', {
            runId: session.runId,
          }),
        );
      }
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
      await fs.mkdir(this.checkpointsDir(session.runId), { recursive: true });
      await atomicWrite(this.statePath(session.runId), JSON.stringify(state, null, 2));
      this.cache.set(session.runId, state);
      this.eventSeq.set(session.runId, 0);
      this.checkpointSeq.set(session.runId, 0);
      await this.updateIndex(state);
      return structuredClone(state);
    });
  }

  /**
   * Reads state.json from disk. Takes the run's lock: an unlocked read could put an older state back into the
   * cache after a concurrent update (losing it), and on Windows it would block that update's rename.
   * Read-only on disk, so it is safe on a run another process is executing.
   */
  async load(runId: RunId): Promise<Result<RunState>> {
    return this.mutex.run(runId, async () => {
      const r = await this.loadLocked(runId);
      return r.ok ? ok(structuredClone(r.value)) : r;
    });
  }

  /** Caller holds the run's lock. */
  private async loadLocked(runId: RunId): Promise<Result<RunState>> {
    const r = await this.readStateFile(this.statePath(runId), runId);
    if (r.ok) this.cache.set(runId, r.value);
    return r;
  }

  /** Parses and validates a state file (state.json or a checkpoint snapshot). Never resets silently. */
  async readStateFile(file: string, runId: RunId): Promise<Result<RunState>> {
    let text: string;
    try {
      text = await fs.readFile(file, 'utf8');
    } catch (e) {
      if (errCode(e) === 'ENOENT') {
        return fail(makeError('RUN_NOT_FOUND', `no state file at ${file}`, C, 'load', { runId }));
      }
      throw e;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (e) {
      return fail(
        makeError('STATE_CORRUPT', `invalid JSON in ${file}: ${errMsg(e)}`, C, 'load', {
          runId,
          details: { file },
        }),
      );
    }
    const version = (raw as { schemaVersion?: unknown } | null)?.schemaVersion;
    if (version !== STATE_SCHEMA_VERSION) {
      return fail(
        makeError(
          'STATE_INCOMPATIBLE',
          `${file} has schemaVersion ${String(version)}, this build supports ${STATE_SCHEMA_VERSION}`,
          C,
          'load',
          { runId, details: { file, found: version, expected: STATE_SCHEMA_VERSION } },
        ),
      );
    }
    const parsed = RunStateSchema.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return fail(
        makeError(
          'STATE_CORRUPT',
          `${file} failed schema validation: ${issue?.path.join('.')} ${issue?.message}`,
          C,
          'load',
          { runId, details: { file } },
        ),
      );
    }
    return ok(raw as RunState);
  }

  /** One append to a JSONL log; the first one in this process repairs a tail left by a crash. */
  private async append(file: string, record: unknown): Promise<void> {
    if (!this.tailReady.has(file)) {
      await repairTail(file);
      this.tailReady.add(file);
    }
    await appendJsonl(file, record);
  }

  private async readEventsFile(runId: RunId): Promise<ExecutionEvent[]> {
    const file = this.eventsPath(runId);
    let r;
    try {
      r = await readJsonl<ExecutionEvent>(file);
    } catch (e) {
      throw new NightGuardFailure(
        makeError('STATE_CORRUPT', errMsg(e), C, 'readEvents', { runId, details: { file } }),
      );
    }
    if (r.truncatedTail) {
      this.opts.warn?.(`STATE_CORRUPT: truncated final line discarded in ${file}`, { runId });
    }
    return r.records;
  }

  /** Caller holds the run's lock. */
  private async ensureLoaded(runId: RunId): Promise<RunState> {
    const cached = this.cache.get(runId);
    if (cached) return cached;
    const r = await this.loadLocked(runId);
    if (!r.ok) throw new NightGuardFailure(r.error);
    return r.value;
  }

  private async lastEventSeq(runId: RunId): Promise<number> {
    return this.eventSeq.get(runId) ?? (await this.readEventsFile(runId)).at(-1)?.seq ?? 0;
  }

  /** Atomic and serialised per run: clone → mutate → validate → atomic write. A throw keeps nothing. */
  async update(runId: RunId, mutate: (s: RunState) => void): Promise<RunState> {
    return this.mutex.run(runId, async () => {
      const current = await this.ensureLoaded(runId);
      const next = structuredClone(current);
      mutate(next);
      next.updatedAt = new Date().toISOString();
      const parsed = RunStateSchema.safeParse(next);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new NightGuardFailure(
          makeError(
            'STATE_CORRUPT',
            `refusing to persist invalid state: ${issue?.path.join('.')} ${issue?.message}`,
            C,
            'update',
            { runId },
          ),
        );
      }
      await atomicWrite(this.statePath(runId), JSON.stringify(next, null, 2));
      this.cache.set(runId, next);
      if (next.session.state !== current.session.state) await this.updateIndex(next);
      return structuredClone(next);
    });
  }

  /** Assigns `seq` (monotonic per run; the input's seq is ignored) and returns the stored event. */
  async appendEvent(e: ExecutionEvent | EventInput): Promise<ExecutionEvent> {
    return this.mutex.run(`events:${e.runId}`, async () => {
      // Lock order is always events → run (nothing emits while holding the run's lock).
      if (!this.cache.has(e.runId)) await this.mutex.run(e.runId, () => this.ensureLoaded(e.runId));
      const seq = (await this.lastEventSeq(e.runId)) + 1;
      const given = e as Partial<ExecutionEvent>;
      const event = {
        ...e,
        eventId: given.eventId || ulid(),
        ts: given.ts || new Date().toISOString(),
        seq,
      } as ExecutionEvent;
      await this.append(this.eventsPath(e.runId), event);
      this.eventSeq.set(e.runId, seq);
      return event;
    });
  }

  async appendHistory(r: AttemptRecord): Promise<void> {
    await this.mutex.run(`history:${r.runId}`, () => this.append(this.historyPath(r.runId), r));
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
   * F64 order: state committed → snapshot copy → stateSha256 → checkpoint file (atomic) → `checkpoint.written`.
   * Failure ⇒ `checkpoint.failed` + CHECKPOINT_WRITE_FAILED (the caller pauses dispatch).
   */
  async writeCheckpoint(runId: RunId, reason: CheckpointReason): Promise<Result<Checkpoint>> {
    const r = await this.mutex.run(runId, async (): Promise<Result<StoredCheckpoint>> => {
      try {
        const current = await this.ensureLoaded(runId);
        const seq =
          (this.checkpointSeq.get(runId) ?? Math.max(0, ...(await this.listCheckpointSeqs(runId)))) + 1;
        const state = structuredClone(current);
        state.lastCheckpointSeq = seq;
        state.updatedAt = new Date().toISOString();
        const json = JSON.stringify(state, null, 2);
        await atomicWrite(this.statePath(runId), json);
        this.cache.set(runId, state);
        const dir = this.checkpointsDir(runId);
        await atomicWrite(path.join(dir, `${seq}.state.json`), json);
        const tasks = Object.values(state.tasks);
        const cp: StoredCheckpoint = {
          checkpointId: `${runId}#${seq}`,
          runId,
          seq,
          schemaVersion: STATE_SCHEMA_VERSION,
          reason,
          createdAt: state.updatedAt,
          completedTaskIds: tasks.filter((t) => TERMINAL_TASK_STATES.includes(t.state)).map((t) => t.taskId),
          pendingTaskIds: tasks.filter((t) => !TERMINAL_TASK_STATES.includes(t.state)).map((t) => t.taskId),
          stateSha256: sha256(json),
          omegaRefs: (await this.opts.omegaRefs?.(runId)) ?? { durableRunIds: [], subagentSessionIds: [] },
          lastEventSeq: await this.lastEventSeq(runId),
        };
        await atomicWrite(path.join(dir, `${seq}.json`), JSON.stringify(cp, null, 2));
        this.checkpointSeq.set(runId, seq);
        return ok(cp);
      } catch (e) {
        if (e instanceof NightGuardFailure) return fail(e.error);
        return fail(
          makeError(
            'CHECKPOINT_WRITE_FAILED',
            `checkpoint (${reason}) failed: ${errMsg(e)}`,
            C,
            'writeCheckpoint',
            {
              runId,
              cause: e,
            },
          ),
        );
      }
    });
    if (r.ok) {
      await this.emit({
        runId,
        type: 'checkpoint.written',
        status: 'succeeded',
        data: { seq: r.value.seq, reason, checkpointId: r.value.checkpointId },
      });
      const { lastEventSeq: _omit, ...cp } = r.value;
      return ok(cp);
    }
    await this.emit({
      runId,
      type: 'checkpoint.failed',
      status: 'failed',
      error: r.error,
      data: { reason },
    }).catch(() => undefined);
    return r;
  }

  private async listCheckpointSeqs(runId: RunId): Promise<number[]> {
    const names = await fs.readdir(this.checkpointsDir(runId)).catch(() => [] as string[]);
    return names
      .map((n) => /^(\d+)\.json$/.exec(n)?.[1])
      .filter((s): s is string => !!s)
      .map(Number)
      .sort((a, b) => a - b);
  }

  async latestCheckpoint(runId: RunId): Promise<Checkpoint | null> {
    return (await this.latestStoredCheckpoint(runId))?.checkpoint ?? null;
  }

  /** Latest checkpoint whose file parses and whose snapshot matches its hash, with its snapshot text. */
  async latestStoredCheckpoint(
    runId: RunId,
  ): Promise<{ checkpoint: StoredCheckpoint; snapshot: string } | null> {
    for (const seq of (await this.listCheckpointSeqs(runId)).reverse()) {
      const v = await this.readCheckpoint(runId, seq);
      if (v) return v;
    }
    return null;
  }

  async readCheckpoint(
    runId: RunId,
    seq: number,
  ): Promise<{ checkpoint: StoredCheckpoint; snapshot: string } | null> {
    const dir = this.checkpointsDir(runId);
    try {
      const raw = JSON.parse(await fs.readFile(path.join(dir, `${seq}.json`), 'utf8')) as StoredCheckpoint;
      const checkpoint = { ...raw, lastEventSeq: raw.lastEventSeq ?? 0 };
      const snapshot = await fs.readFile(path.join(dir, `${seq}.state.json`), 'utf8');
      if (sha256(snapshot) !== checkpoint.stateSha256) {
        this.opts.warn?.(`checkpoint ${runId}#${seq} snapshot hash mismatch; skipping`, { runId, seq });
        return null;
      }
      return { checkpoint, snapshot };
    } catch {
      return null;
    }
  }

  async listRuns(): Promise<{ runId: RunId; state: SessionState; startedAt: string }[]> {
    return (await this.readIndex()).map(({ runId, state, startedAt }) => ({ runId, state, startedAt }));
  }

  /** D15: atomic JSON write of a run artifact; `relPath` must stay inside the run directory. */
  async writeArtifact(runId: RunId, relPath: string, data: unknown): Promise<Result<string>> {
    const root = path.resolve(this.runDir(runId));
    const target = path.resolve(root, relPath);
    if (!target.startsWith(root + path.sep)) {
      return fail(
        makeError('ILLEGAL_STATE', `artifact path escapes run dir: ${relPath}`, C, 'writeArtifact', {
          runId,
        }),
      );
    }
    try {
      await atomicWrite(target, JSON.stringify(data, null, 2));
      return ok(target);
    } catch (e) {
      return fail(
        makeError('CHECKPOINT_WRITE_FAILED', `artifact ${relPath}: ${errMsg(e)}`, C, 'writeArtifact', {
          runId,
          cause: e,
        }),
      );
    }
  }

  /** Proposal (answers Prasannaa's §4 question): read a JSON artifact written by writeArtifact. */
  async readArtifact<T = unknown>(runId: RunId, relPath: string): Promise<T | undefined> {
    const root = path.resolve(this.runDir(runId));
    const target = path.resolve(root, relPath);
    if (!target.startsWith(root + path.sep)) return undefined;
    try {
      return JSON.parse(await fs.readFile(target, 'utf8')) as T;
    } catch {
      return undefined;
    }
  }

  private async readIndex(): Promise<RunIndexEntry[]> {
    try {
      return JSON.parse(await fs.readFile(this.indexPath(), 'utf8')) as RunIndexEntry[];
    } catch (e) {
      if (errCode(e) === 'ENOENT') return [];
      throw new NightGuardFailure(
        makeError('STATE_CORRUPT', `invalid ${this.indexPath()}: ${errMsg(e)}`, C, 'listRuns'),
      );
    }
  }

  private async updateIndex(s: RunState): Promise<void> {
    await this.mutex.run('__index__', async () => {
      const idx = await this.readIndex();
      const entry: RunIndexEntry = {
        runId: s.session.runId,
        state: s.session.state,
        startedAt: s.session.startedAt,
        updatedAt: s.updatedAt,
      };
      const i = idx.findIndex((e) => e.runId === entry.runId);
      if (i >= 0) idx[i] = entry;
      else idx.push(entry);
      await atomicWrite(this.indexPath(), JSON.stringify(idx, null, 2));
    });
  }

  /** F77 contribution: wait for every queued write to reach disk. */
  async flush(): Promise<void> {
    await this.mutex.drain();
  }

  /** Drops in-memory caches (recovery and tests use it to read from disk like a fresh process). */
  forget(runId: RunId): void {
    this.cache.delete(runId);
    this.eventSeq.delete(runId);
    this.checkpointSeq.delete(runId);
    this.tailReady.clear();
  }
}
