/**
 * Execution scope for agent tools.
 *
 * Omega tools are registered once, when the runtime is built, but stages run concurrently (up to
 * maxConcurrentTasks). Each stage runs its Omega call inside `withScope`, so a tool reads the inputs of
 * *its* execution (the workspace, plan, repository path) from host state and never from model-written
 * arguments, and records what the real service returned. Stage results are taken from these records,
 * never parsed out of LLM text (doc 01 §3.4: "the decision is computed in code").
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { RunId, WorkItemId } from '../contracts/common.js';

export interface ToolRecord {
  tool: string;
  ok: boolean;
  output: unknown;
  at: string;
}

export interface ExecutionScope {
  runId: RunId;
  workItemId: WorkItemId;
  executionId: string;
  /** Host-supplied inputs for this execution's tools (e.g. { plan, workspace, execution }). */
  inputs: Record<string, unknown>;
  /** Aborts on shutdown and when this execution's time is up; long-running tools must honour it. */
  signal?: AbortSignal;
  records: ToolRecord[];
  /** Tools of this execution that are still working. */
  running: Set<Promise<unknown>>;
}

const storage = new AsyncLocalStorage<ExecutionScope>();

/** `seed` carries earlier records into a follow-up run of the same execution (host-side handoff). */
export function withScope<T>(
  scope: Omit<ExecutionScope, 'records' | 'running'>,
  fn: () => Promise<T>,
  seed: readonly ToolRecord[] = [],
): Promise<{ value: T; records: ToolRecord[] }> {
  const full: ExecutionScope = { ...scope, records: [...seed], running: new Set() };
  return storage.run(full, async () => ({ value: await fn(), records: full.records }));
}

export function currentScope(): ExecutionScope {
  const s = storage.getStore();
  if (!s) throw new Error('agent tool called outside an execution scope');
  return s;
}

/** Marks a tool as working until its promise settles. */
export function trackTool<T>(work: Promise<T>): Promise<T> {
  const running = storage.getStore()?.running;
  running?.add(work);
  const done = () => void running?.delete(work);
  work.then(done, done);
  return work;
}

/**
 * Omega gives up on a run at its deadline or on an abort, but cannot stop a tool that is already working. A
 * stage waits here until its tools have ended (they get `signal`), so nothing of a finished execution still
 * works in a worktree that the next attempt resets.
 */
export async function toolsStopped(maxWaitMs = 25_000): Promise<void> {
  const { running } = currentScope();
  if (running.size === 0) return;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.allSettled([...running]),
    new Promise((done) => (timer = setTimeout(done, maxWaitMs))),
  ]);
  clearTimeout(timer);
}

/** No-op outside a scope (e.g. the init probe), so a stray tool call cannot crash the runtime. */
export function record(tool: string, ok: boolean, output: unknown): void {
  storage.getStore()?.records.push({ tool, ok, output, at: new Date().toISOString() });
}

/** Last successful output of `tool`, or undefined when the agent never called it successfully. */
export function lastOutput<T>(records: readonly ToolRecord[], tool: string): T | undefined {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i] as ToolRecord;
    if (r.tool === tool && r.ok) return r.output as T;
  }
  return undefined;
}
