/**
 * ShutdownController — F77 Graceful Shutdown (doc 01 §4.8).
 * Triggers: SIGINT / SIGTERM, or the `runs/<runId>/STOP` file written by `nightguard stop` (Windows-safe).
 * Sequence: `session.shutdown_requested` → WorkflowEngine.requestStop (stops launching, aborts stages; the
 * repair stage calls SubagentSupervisor.cancel; active tasks end `interrupted`; engine flushes, checkpoints
 * `shutdown` and emits `session.stopped`) → onStopped(0). A second signal exits immediately with 130.
 */
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RunId } from '../contracts/common.js';
import type { EventBus } from '../contracts/events.js';

export interface Stoppable {
  requestStop(reason: string): Promise<unknown>;
}

export const stopFilePath = (runsDir: string, runId: RunId): string => join(runsDir, runId, 'STOP');

/** Used by `nightguard stop --run-id` (Agneay's CLI) to ask a detached run to stop. */
export async function writeStopFile(
  runsDir: string,
  runId: RunId,
  reason = 'nightguard stop',
): Promise<string> {
  const path = stopFilePath(runsDir, runId);
  await mkdir(join(runsDir, runId), { recursive: true });
  await writeFile(path, JSON.stringify({ reason, at: new Date().toISOString() }));
  return path;
}

/** A resumed run reuses its runId: the STOP file that ended the earlier process must not stop it again. */
export async function clearStopFile(runsDir: string, runId: RunId): Promise<void> {
  await rm(stopFilePath(runsDir, runId), { force: true });
}

export class ShutdownController {
  private requested: Promise<void> | null = null;
  private poll: NodeJS.Timeout | null = null;
  private readonly handlers = new Map<NodeJS.Signals, () => void>();

  constructor(
    private readonly deps: {
      runId: RunId;
      bus: EventBus;
      engine: Stoppable;
      stopFile: string;
      pollMs?: number;
      onStopped?: (exitCode: number) => void;
      forceExit?: (exitCode: number) => void; // default process.exit
      proc?: Pick<NodeJS.Process, 'on' | 'off'>;
    },
  ) {}

  install(): void {
    const proc = this.deps.proc ?? process;
    for (const sig of ['SIGINT', 'SIGTERM'] as NodeJS.Signals[]) {
      const h = () => void this.trigger(sig);
      this.handlers.set(sig, h);
      proc.on(sig, h);
    }
    this.poll = setInterval(() => {
      if (existsSync(this.deps.stopFile)) void this.trigger('STOP_FILE');
    }, this.deps.pollMs ?? 2_000);
    this.poll.unref?.();
  }

  dispose(): void {
    const proc = this.deps.proc ?? process;
    for (const [sig, h] of this.handlers) proc.off(sig, h);
    this.handlers.clear();
    if (this.poll) clearInterval(this.poll);
    this.poll = null;
  }

  get stopping(): boolean {
    return this.requested !== null;
  }

  trigger(signal: string): Promise<void> {
    if (this.requested) {
      if (signal !== 'STOP_FILE') (this.deps.forceExit ?? ((c) => process.exit(c)))(130);
      return this.requested;
    }
    if (this.poll) clearInterval(this.poll);
    this.requested = (async () => {
      await this.deps.bus.emit({
        runId: this.deps.runId,
        type: 'session.shutdown_requested',
        status: 'info',
        data: { signal },
      });
      await this.deps.engine.requestStop(signal === 'STOP_FILE' ? 'stop_requested' : signal);
      this.deps.onStopped?.(0);
    })();
    return this.requested;
  }
}
