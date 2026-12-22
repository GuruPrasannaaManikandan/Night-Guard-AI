/**
 * Heartbeat and StatusProvider — F76 Execution Monitoring (doc 01 §4.8).
 * Heartbeat writes `runs/<runId>/heartbeat.json` every 15 s through StateStore.writeArtifact (D15).
 * StatusProvider builds RunProgress (D12) from state + heartbeat; heartbeat older than 60 s ⇒ stale.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Result, RunId, TaskId } from '../contracts/common.js';
import type { RunProgress } from '../contracts/orchestration.js';
import type { RunState, StateStore } from '../contracts/persistence.js';
import { TASK_STATES } from '../contracts/tasks.js';
import type { TaskState } from '../contracts/tasks.js';
import { fail, makeError, ok } from '../core/errors.js';

export const HEARTBEAT_INTERVAL_MS = 15_000;
export const HEARTBEAT_STALE_MS = 60_000;
const ACTIVE_TASK_STATES: readonly TaskState[] = ['assigned', 'running', 'verifying'];
const LIVE_SESSION_STATES = ['starting', 'running', 'stopping', 'recovering'];

export interface HeartbeatRecord {
  runId: RunId;
  pid: number;
  ts: string;
  activeTaskIds: TaskId[];
  counts: Record<TaskState, number>;
}

export function countTasks(s: RunState): Record<TaskState, number> {
  const c = Object.fromEntries(TASK_STATES.map((k) => [k, 0])) as Record<TaskState, number>;
  for (const t of Object.values(s.tasks)) c[t.state]++;
  return c;
}
export const activeTaskIds = (s: RunState): TaskId[] =>
  Object.values(s.tasks)
    .filter((t) => ACTIVE_TASK_STATES.includes(t.state))
    .map((t) => t.taskId);

export class Heartbeat {
  private timer: NodeJS.Timeout | null = null;
  private last: Promise<void> = Promise.resolve();
  constructor(
    private readonly deps: {
      runId: RunId;
      store: Pick<StateStore, 'load' | 'writeArtifact'>;
      intervalMs?: number;
      onBeat?: () => Promise<void>; // e.g. AgentStatusTracker.touch
      now?: () => Date;
      pid?: number;
    },
  ) {}

  start(): void {
    if (this.timer) return;
    void this.beat();
    this.timer = setInterval(() => void this.beat(), this.deps.intervalMs ?? HEARTBEAT_INTERVAL_MS);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.last;
  }

  beat(): Promise<void> {
    this.last = this.last
      .then(async () => {
        const s = await this.deps.store.load(this.deps.runId);
        if (!s.ok) return;
        const rec: HeartbeatRecord = {
          runId: this.deps.runId,
          pid: this.deps.pid ?? process.pid,
          ts: (this.deps.now ?? (() => new Date()))().toISOString(),
          activeTaskIds: activeTaskIds(s.value),
          counts: countTasks(s.value),
        };
        await this.deps.store.writeArtifact(this.deps.runId, 'heartbeat.json', rec);
        await this.deps.onBeat?.().catch(() => undefined);
      })
      .catch(() => undefined);
    return this.last;
  }
}

export type HeartbeatReader = (runId: RunId) => Promise<HeartbeatRecord | null>;

/** Read-only reader of `<runsDir>/<runId>/heartbeat.json` (the path StateStore.writeArtifact uses, D15). */
export const fileHeartbeatReader =
  (runsDir: string): HeartbeatReader =>
  async (runId) => {
    try {
      return JSON.parse(await readFile(join(runsDir, runId, 'heartbeat.json'), 'utf8')) as HeartbeatRecord;
    } catch {
      return null;
    }
  };

export class StatusProvider {
  constructor(
    private readonly deps: {
      store: Pick<StateStore, 'load'>;
      readHeartbeat: HeartbeatReader;
      staleAfterMs?: number;
      now?: () => number;
    },
  ) {}

  async status(runId: RunId): Promise<Result<RunProgress>> {
    const s = await this.deps.store.load(runId);
    if (!s.ok) {
      return fail(
        s.error.code === 'RUN_NOT_FOUND'
          ? s.error
          : makeError('RUN_NOT_FOUND', `no run with id ${runId}`, 'runtime/StatusProvider', 'status', {
              runId,
            }),
      );
    }
    const state = s.value;
    const hb = await this.deps.readHeartbeat(runId);
    const now = (this.deps.now ?? Date.now)();
    const staleMs = this.deps.staleAfterMs ?? HEARTBEAT_STALE_MS;
    const live = LIVE_SESSION_STATES.includes(state.session.state);
    const hbAge = hb ? now - Date.parse(hb.ts) : Infinity;
    return ok({
      runId,
      state: state.session.state,
      activeTaskIds: activeTaskIds(state),
      counts: countTasks(state), // from state.json, never from the heartbeat (F76 success condition)
      agents: Object.values(state.agents).map((a) => ({
        ...a,
        status: live && now - Date.parse(a.updatedAt) > staleMs && a.status !== 'failed' ? 'stale' : a.status,
      })),
      ...(hb ? { heartbeatAt: hb.ts } : {}),
      stale: live && hbAge > staleMs,
    });
  }
}
