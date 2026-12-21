/**
 * SessionManager — F75 Session Management (doc 01 §4.8).
 * - runId per INTEGRATION_MATRIX §6.1 (`ng-<UTC yyyyMMdd-HHmmss>-<6 hex>`).
 * - One active run per repository: exclusive-create lock at `.nightguard/locks/<repositoryId>.lock` (D16)
 *   holding { pid, runId, createdAt }; a lock whose pid is dead is stale and replaced. Second run ⇒ RUN_LOCKED.
 * - StateStore.createRun (Deeraj) then `session.started`. Unknown id ⇒ RUN_NOT_FOUND.
 */
import { mkdir, open, readFile, rm } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import type { NightGuardError, Result, RunId } from '../contracts/common.js';
import type { EventBus } from '../contracts/events.js';
import { newRunId } from '../contracts/ids.js';
import type { MaintenanceSession, RunOptions } from '../contracts/orchestration.js';
import type { RunState, StateStore } from '../contracts/persistence.js';
import { fail, makeError, ok } from '../core/errors.js';

const C = 'runtime/SessionManager';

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
      host: { hostname: hostname(), pid: this.pid(), platform: process.platform, node: process.version },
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
      return JSON.parse(await readFile(this.lockPath(repositoryId), 'utf8')) as LockInfo;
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
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fh = await open(path, 'wx');
        try {
          await fh.writeFile(JSON.stringify(info));
        } finally {
          await fh.close();
        }
        return ok(undefined);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
          return fail(
            makeError('RUN_LOCKED', `cannot create lock ${path}: ${String(err)}`, C, 'acquire', {
              runId,
              cause: err,
            }),
          );
        }
        const held = await this.readLock(repositoryId);
        const alive = held ? (this.deps.pidAlive ?? isPidAlive)(held.pid) : false;
        if (held && alive) {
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
        await rm(path, { force: true }); // stale (dead pid or unreadable): replace once
      }
    }
    return fail(makeError('RUN_LOCKED', `lock ${path} could not be acquired`, C, 'acquire', { runId }));
  }

  private pid(): number {
    return this.deps.pid ?? process.pid;
  }
}
