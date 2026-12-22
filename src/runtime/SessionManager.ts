/**
 * SessionManager — F75 Session Management (doc 01 §4.8).
 * - runId per INTEGRATION_MATRIX §6.1 (`ng-<UTC yyyyMMdd-HHmmss>-<6 hex>`).
 * - One active run per repository: lock at `.nightguard/locks/<repositoryId>.lock` (D16) holding
 *   { pid, runId, createdAt }. Second run ⇒ RUN_LOCKED. Safe across processes:
 *   - created atomically: the content is written to a private temp file, then hard-linked into place
 *     (link fails with EEXIST if a lock exists), so no process ever sees a partially written lock;
 *   - a stale lock (dead pid, or unreadable and older than LOCK_UNREADABLE_GRACE_MS) is broken only by
 *     the holder of `<lock>.break` (exclusive mkdir), which re-checks it first, so a live or just-created
 *     lock is never deleted; a break guard left by a crashed process expires after LOCK_BREAK_STALE_MS;
 *   - release removes the lock only when it still names this run.
 * - StateStore.createRun (Deeraj) then `session.started`. Unknown id ⇒ RUN_NOT_FOUND.
 */
import { randomBytes } from 'node:crypto';
import { link, mkdir, open, readFile, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import type { NightGuardError, Result, RunId } from '../contracts/common.js';
import type { EventBus } from '../contracts/events.js';
import { newRunId } from '../contracts/ids.js';
import type { MaintenanceSession, RunOptions } from '../contracts/orchestration.js';
import type { RunState, StateStore } from '../contracts/persistence.js';
import { fail, makeError, ok } from '../core/errors.js';

const C = 'runtime/SessionManager';

/** An unreadable lock younger than this may still be being written (non-link fallback): never stale. */
export const LOCK_UNREADABLE_GRACE_MS = 10_000;
/** A `<lock>.break` guard older than this belongs to a crashed breaker and may be removed. */
export const LOCK_BREAK_STALE_MS = 30_000;

export interface LockInfo {
  pid: number;
  runId: RunId;
  createdAt: string;
}

export interface CreateSessionInput {
  repositoryId: string;
  baseSha: string;
  options: RunOptions;
  configHash: string;
  runId?: RunId; // detached child reuses the parent's id
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'; // exists, owned by someone else
  }
}

export class SessionManager {
  constructor(
    private readonly deps: {
      store: Pick<StateStore, 'createRun' | 'load' | 'update' | 'listRuns'>;
      bus: EventBus;
      locksDir: string; // <repo>/.nightguard/locks
      now?: () => Date;
      pid?: number;
      pidAlive?: (pid: number) => boolean;
    },
  ) {}

  lockPath(repositoryId: string): string {
    return join(this.deps.locksDir, `${repositoryId}.lock`);
  }

  async create(input: CreateSessionInput): Promise<Result<MaintenanceSession>> {
    const now = (this.deps.now ?? (() => new Date()))();
    const runId = input.runId ?? newRunId(now);
    const locked = await this.acquire(input.repositoryId, runId, now);
    if (!locked.ok) return locked;
    const session: MaintenanceSession = {
      runId,
      repositoryId: input.repositoryId,
      state: 'starting',
      startedAt: now.toISOString(),
      baseSha: input.baseSha,
      options: input.options,
      configHash: input.configHash,
      host: this.host(),
    };
    try {
      await this.deps.store.createRun(session);
    } catch (err) {
      await this.release(input.repositoryId, runId);
      return fail(
        makeError('CHECKPOINT_WRITE_FAILED', `could not create run state: ${String(err)}`, C, 'create', {
          runId,
          cause: err,
        }),
      );
    }
    await this.deps.bus.emit({
      runId,
      type: 'session.started',
      status: 'started',
      data: {
        options: input.options,
        baseSha: input.baseSha,
        repositoryId: input.repositoryId,
        pid: this.pid(),
      },
    });
    return ok(session);
  }

  /** Takes the repository lock for an existing run (resume). RUN_LOCKED if any run is active for it. */
  lockForResume(repositoryId: string, runId: RunId): Promise<Result<void>> {
    return this.acquire(repositoryId, runId, (this.deps.now ?? (() => new Date()))());
  }

  /** An existing run continues in this process: `recovering` until the engine sets `running` (doc 03 §5). */
  async markRecovering(runId: RunId): Promise<MaintenanceSession> {
    const s = await this.deps.store.update(runId, (st) => {
      st.session.state = 'recovering';
      delete st.session.endedAt;
      st.session.host = this.host();
    });
    return s.session;
  }

  /** Session could not start (e.g. OMEGA_INIT_FAILED): never `running`. Releases the lock. */
  async failToStart(session: MaintenanceSession, error: NightGuardError): Promise<void> {
    await this.deps.store.update(session.runId, (s) => {
      s.session.state = 'failed_to_start';
      s.session.endedAt = (this.deps.now ?? (() => new Date()))().toISOString();
    });
    await this.deps.bus.emit({
      runId: session.runId,
      type: 'session.failed_to_start',
      status: 'failed',
      error,
      data: { error: { code: error.code } },
    });
    await this.release(session.repositoryId, session.runId);
  }

  async get(runId: RunId): Promise<Result<RunState>> {
    const r = await this.deps.store.load(runId);
    if (!r.ok && r.error.code !== 'RUN_NOT_FOUND') return r;
    if (!r.ok) return fail(makeError('RUN_NOT_FOUND', `no run with id ${runId}`, C, 'get', { runId }));
    return r;
  }

  list(): ReturnType<StateStore['listRuns']> {
    return this.deps.store.listRuns();
  }

  async readLock(repositoryId: string): Promise<LockInfo | null> {
    try {
      const v = JSON.parse(await readFile(this.lockPath(repositoryId), 'utf8')) as Partial<LockInfo>;
      return typeof v.pid === 'number' && typeof v.runId === 'string' ? (v as LockInfo) : null;
    } catch {
      return null;
    }
  }

  /** Removes the lock only when it belongs to `runId` (never another run's lock). */
  async release(repositoryId: string, runId: RunId): Promise<void> {
    const held = await this.readLock(repositoryId);
    if (held && held.runId === runId) await rm(this.lockPath(repositoryId), { force: true });
  }

  private async acquire(repositoryId: string, runId: RunId, now: Date): Promise<Result<void>> {
    await mkdir(this.deps.locksDir, { recursive: true });
    const path = this.lockPath(repositoryId);
    const info: LockInfo = { pid: this.pid(), runId, createdAt: now.toISOString() };
    for (let attempt = 0; attempt < 5; attempt++) {
      let created: boolean;
      try {
        created = await this.createExclusive(path, info);
      } catch (err) {
        return fail(
          makeError('RUN_LOCKED', `cannot create lock ${path}: ${String(err)}`, C, 'acquire', {
            runId,
            cause: err,
          }),
        );
      }
      if (created) {
        const mine = await this.readLock(repositoryId);
        if (mine?.runId === runId && mine.pid === info.pid) return ok(undefined);
        continue; // never expected; re-check rather than assume ownership
      }
      const held = await this.readLock(repositoryId);
      if (held && this.alive(held.pid)) {
        return fail(
          makeError(
            'RUN_LOCKED',
            `run ${held.runId} (pid ${held.pid}) is already active for this repository`,
            C,
            'acquire',
            {
              runId,
              details: { heldBy: held.runId, pid: held.pid },
            },
          ),
        );
      }
      if (!held && !(await this.olderThan(path, LOCK_UNREADABLE_GRACE_MS))) {
        return fail(
          makeError('RUN_LOCKED', `lock ${path} is being created by another process`, C, 'acquire', {
            runId,
          }),
        );
      }
      await this.breakStale(repositoryId);
      await new Promise((r) => setTimeout(r, 5 + Math.floor(Math.random() * 20)));
    }
    return fail(makeError('RUN_LOCKED', `lock ${path} could not be acquired`, C, 'acquire', { runId }));
  }

  /** Atomic create-if-absent with complete content. false ⇔ a lock already exists. */
  private async createExclusive(path: string, info: LockInfo): Promise<boolean> {
    const tmp = `${path}.${info.pid}.${randomBytes(6).toString('hex')}.tmp`;
    await writeFile(tmp, JSON.stringify(info));
    try {
      await link(tmp, path);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') return false;
      if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EXDEV') throw err;
      // File system without hard links: exclusive create; readers treat a young unreadable lock as live.
      try {
        const fh = await open(path, 'wx');
        try {
          await fh.writeFile(JSON.stringify(info));
        } finally {
          await fh.close();
        }
        return true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
        throw e;
      }
    } finally {
      await unlink(tmp).catch(() => undefined);
    }
  }

  /** Removes the lock only if it is still stale, while holding the exclusive break guard. */
  private async breakStale(repositoryId: string): Promise<void> {
    const path = this.lockPath(repositoryId);
    const guard = `${path}.break`;
    try {
      await mkdir(guard);
    } catch (err) {
      if (
        (err as NodeJS.ErrnoException).code === 'EEXIST' &&
        (await this.olderThan(guard, LOCK_BREAK_STALE_MS))
      ) {
        await rmdir(guard).catch(() => undefined); // left by a crashed breaker
      }
      return; // someone else is breaking it; retry the create
    }
    try {
      const held = await this.readLock(repositoryId);
      const stale = held ? !this.alive(held.pid) : await this.olderThan(path, LOCK_UNREADABLE_GRACE_MS);
      if (stale) await rm(path, { force: true });
    } finally {
      await rmdir(guard).catch(() => undefined);
    }
  }

  private async olderThan(path: string, ms: number): Promise<boolean> {
    try {
      const st = await stat(path);
      return Date.now() - st.mtimeMs > ms; // real file age, independent of an injected clock
    } catch {
      return true; // gone
    }
  }

  private alive(pid: number): boolean {
    return (this.deps.pidAlive ?? isPidAlive)(pid);
  }

  private host(): MaintenanceSession['host'] {
    return { hostname: hostname(), pid: this.pid(), platform: process.platform, node: process.version };
  }

  private pid(): number {
    return this.deps.pid ?? process.pid;
  }
}
