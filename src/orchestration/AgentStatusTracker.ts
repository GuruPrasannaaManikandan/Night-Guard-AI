/**
 * AgentStatusTracker — F44 Agent Status Tracking (doc 01 F44, INTEGRATION_MATRIX §7.3).
 * - Keeps one AgentStatusRecord per agent, persisted in RunState.agents via StateStore.update,
 *   each change emitted as `agent.status_changed` with run and agent ids.
 * - D11: `stale` is computed on read (updatedAt older than staleAfterMs) and never persisted.
 * - Concurrency: an agent can serve several tasks (repair, up to maxConcurrentTasks); it is `running`
 *   while it has at least one active task and returns to `idle` when the last one ends.
 */
import type { AgentId, NightGuardError, RunId, WorkItemId } from '../contracts/common.js';
import type { EventBus } from '../contracts/events.js';
import type { AgentState, AgentStatusRecord } from '../contracts/orchestration.js';
import type { StateStore } from '../contracts/persistence.js';
import { NightGuardFailure, makeError } from '../core/errors.js';

type PersistedState = Exclude<AgentState, 'stale'>;

const AGENT_EDGES: Record<PersistedState, readonly PersistedState[]> = {
  initialising: ['idle', 'failed'],
  idle: ['running', 'failed', 'interrupted', 'completed', 'initialising'],
  running: ['idle', 'failed', 'interrupted', 'completed'],
  failed: ['initialising'],
  interrupted: ['initialising', 'idle'],
  completed: ['initialising', 'idle'],
};

export interface AgentStatusTrackerOptions {
  runId: RunId;
  store: Pick<StateStore, 'update'>;
  bus: EventBus;
  staleAfterMs: number; // heartbeatStaleMs; doc 01 F76 uses 60 s
  now?: () => Date;
}

export class AgentStatusTracker {
  private readonly records = new Map<AgentId, AgentStatusRecord>();
  private readonly active = new Map<AgentId, Set<WorkItemId>>();
  private readonly opts: AgentStatusTrackerOptions;
  private readonly now: () => Date;

  constructor(opts: AgentStatusTrackerOptions) {
    this.opts = opts;
    this.now = opts.now ?? (() => new Date());
  }

  /** Registers agents in `initialising` (first status of F44's initialising → idle → running → idle). */
  async register(agentIds: readonly AgentId[]): Promise<void> {
    for (const agentId of agentIds) {
      const prev = this.records.get(agentId);
      if (prev && prev.status !== 'failed' && prev.status !== 'interrupted' && prev.status !== 'completed')
        continue;
      await this.write(agentId, 'initialising', { from: prev?.status ?? 'unregistered' });
    }
  }

  async set(
    agentId: AgentId,
    to: PersistedState,
    extra: { taskId?: WorkItemId; error?: NightGuardError } = {},
  ): Promise<AgentStatusRecord> {
    const prev = this.records.get(agentId);
    if (!prev) throw this.unknown(agentId);
    const from = prev.status as PersistedState;
    if (from === to) return this.get(agentId) as AgentStatusRecord;
    if (!AGENT_EDGES[from].includes(to)) {
      throw new NightGuardFailure(
        makeError(
          'ILLEGAL_TRANSITION',
          `agent ${agentId}: ${from} → ${to} is not legal`,
          'orchestration/AgentStatusTracker',
          'set',
          {
            runId: this.opts.runId,
            details: { agentId, from, to },
          },
        ),
      );
    }
    if (to !== 'running') this.active.get(agentId)?.clear();
    return this.write(agentId, to, { from, ...extra });
  }

  /** The agent starts work on `taskId`; idle → running on the first active task. */
  async begin(agentId: AgentId, taskId: WorkItemId): Promise<void> {
    const set = this.active.get(agentId) ?? new Set<WorkItemId>();
    this.active.set(agentId, set);
    set.add(taskId);
    const rec = this.records.get(agentId);
    if (!rec) throw this.unknown(agentId);
    if (rec.status === 'running') {
      await this.write(agentId, 'running', { from: 'running', taskId, quiet: true });
    } else {
      await this.set(agentId, 'running', { taskId });
    }
  }

  /** The agent finished `taskId`; running → idle when no task is left (unless it failed meanwhile). */
  async end(agentId: AgentId, taskId: WorkItemId): Promise<void> {
    const set = this.active.get(agentId);
    set?.delete(taskId);
    const rec = this.records.get(agentId);
    if (rec?.status === 'running' && (!set || set.size === 0)) await this.set(agentId, 'idle');
  }

  activeTasks(agentId: AgentId): WorkItemId[] {
    return [...(this.active.get(agentId) ?? [])];
  }

  /** Current record; `stale` when the last update is older than staleAfterMs (D11, never persisted). */
  get(agentId: AgentId): AgentStatusRecord | undefined {
    const rec = this.records.get(agentId);
    if (!rec) return undefined;
    const age = this.now().getTime() - Date.parse(rec.updatedAt);
    return age > this.opts.staleAfterMs ? { ...rec, status: 'stale' } : { ...rec };
  }

  list(): AgentStatusRecord[] {
    return [...this.records.keys()].map((id) => this.get(id) as AgentStatusRecord);
  }

  /** F40: failed, stale, initialising or unregistered agents receive no tasks. */
  isAvailable(agentId: AgentId): boolean {
    const s = this.get(agentId)?.status;
    return s === 'idle' || s === 'running' || s === 'completed';
  }

  /** Heartbeat refresh (F76): re-stamps healthy agents so `stale` means "the process stopped updating". */
  async touch(): Promise<void> {
    const ts = this.now().toISOString();
    for (const [id, rec] of this.records) {
      if (rec.status !== 'failed') this.records.set(id, { ...rec, updatedAt: ts });
    }
    const snapshot = Object.fromEntries(this.records);
    await this.opts.store.update(this.opts.runId, (s) => {
      Object.assign(s.agents, structuredClone(snapshot));
    });
  }

  private async write(
    agentId: AgentId,
    to: PersistedState,
    extra: { from: string; taskId?: WorkItemId; error?: NightGuardError; quiet?: boolean },
  ): Promise<AgentStatusRecord> {
    const rec: AgentStatusRecord = { agentId, status: to, updatedAt: this.now().toISOString() };
    const taskId = extra.taskId ?? (to === 'running' ? this.records.get(agentId)?.currentTaskId : undefined);
    if (taskId) rec.currentTaskId = taskId;
    if (extra.error) rec.lastError = extra.error;
    else if (to !== 'idle' && to !== 'initialising' && this.records.get(agentId)?.lastError) {
      rec.lastError = this.records.get(agentId)?.lastError as NightGuardError;
    }
    await this.opts.store.update(this.opts.runId, (s) => {
      s.agents[agentId] = structuredClone(rec);
    });
    this.records.set(agentId, rec);
    if (!extra.quiet) {
      await this.opts.bus.emit({
        runId: this.opts.runId,
        type: 'agent.status_changed',
        agentId,
        ...(taskId ? { taskId } : {}),
        status: to === 'failed' ? 'failed' : 'info',
        ...(extra.error ? { error: extra.error } : {}),
        data: { agentId, from: extra.from, to },
      });
    }
    return { ...rec };
  }

  private unknown(agentId: AgentId): NightGuardFailure {
    return new NightGuardFailure(
      makeError(
        'AGENT_UNAVAILABLE',
        `agent ${agentId} is not registered`,
        'orchestration/AgentStatusTracker',
        'set',
        {
          runId: this.opts.runId,
        },
      ),
    );
  }
}
