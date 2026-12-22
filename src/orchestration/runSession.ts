/**
 * runSession — the one runtime entry point `nightguard run` (Agneay's CLI) calls, for the foreground run
 * and for the detached child (`--internal-child --run-id <id>`). It connects the pieces in doc 01 §4.8:
 *
 *   SessionManager.create  (lock + StateStore.createRun + session.started)   RUN_LOCKED ⇒ exit 6
 *   ShutdownController     (SIGINT/SIGTERM + STOP file, installed at once, so a stop during the
 *                           scheduled wait or the Omega init is honoured too)
 *   Scheduler.waitUntil    (--start-at; session.scheduled)
 *   prepareRun             (real Omega init)          failure ⇒ SessionManager.failToStart, exit 3
 *   Heartbeat              (started before the engine, always stopped)
 *   WorkflowEngine.start   (completed ⇒ 0, stopped ⇒ 0 (doc 01 §4.8), failed ⇒ 1)
 *   finally                heartbeat stopped, signal handlers removed, lock released
 *
 * Exit codes follow doc 04 §4.1 (the CLI may override them). The session never stays `starting` or
 * `running` when this function returns; every path is covered by tests/orchestration/runSession.test.ts.
 * Resume (`nightguard resume`) stays a separate CLI path that calls `WorkflowEngine.resume` after
 * Deeraj's RecoveryService.plan; see OMEGA_INTEGRATION_NOTES I14 and proposal C14.
 */
import type { NightGuardError, RunId } from '../contracts/common.js';
import type { EventBus } from '../contracts/events.js';
import type { StateStore } from '../contracts/persistence.js';
import { toNightGuardError } from '../core/errors.js';
import { Heartbeat, HEARTBEAT_INTERVAL_MS } from '../runtime/Heartbeat.js';
import { Scheduler } from '../runtime/Scheduler.js';
import { SessionManager } from '../runtime/SessionManager.js';
import type { CreateSessionInput } from '../runtime/SessionManager.js';
import { ShutdownController, stopFilePath } from '../runtime/ShutdownController.js';
import { prepareRun } from './composition.js';
import type { PrepareRunInput, PreparedRun } from './composition.js';
import type { EngineOutcome } from './WorkflowEngine.js';

const C = 'orchestration/runSession';

export interface RunSessionInput {
  session: CreateSessionInput;
  store: StateStore;
  bus: EventBus;
  /** <repo>/.nightguard/locks */
  locksDir: string;
  /** <repo>/.nightguard/runs (STOP file location) */
  runsDir: string;
  /** Parsed `--start-at` (Scheduler.parseStartAt, CONFIG_INVALID handled by the CLI before this call). */
  startAt?: Date;
  prepare: Omit<PrepareRunInput, 'runId' | 'bus'>;
  heartbeatIntervalMs?: number;
  stopPollMs?: number;
  /** For tests: signal source and the forced exit on a second signal (default process / process.exit). */
  proc?: Pick<NodeJS.Process, 'on' | 'off'>;
  forceExit?: (code: number) => void;
  /** For tests: replaces prepareRun (e.g. to inject an init failure). */
  prepareRun?: (input: PrepareRunInput) => ReturnType<typeof prepareRun>;
  /** Called once the engine exists (the CLI prints the runId / pid here). */
  onStarted?: (runId: RunId) => void;
}

export type RunSessionOutcome =
  | { state: 'failed_to_start'; runId?: RunId; error: NightGuardError; exitCode: number }
  | (EngineOutcome & { runId: RunId; exitCode: number; error?: NightGuardError });

/** doc 04 §4.1 */
export function exitCodeFor(error: NightGuardError): number {
  const c = error.code;
  if (c === 'RUN_LOCKED') return 6;
  if (c === 'RUN_NOT_FOUND') return 4;
  if (c === 'NOT_IMPLEMENTED') return 2;
  if (c.startsWith('STATE_') || c === 'RECOVERY_UNSAFE') return 5;
  if (c.startsWith('CONFIG_') || c === 'OMEGA_INIT_FAILED' || c === 'AGENT_UNAVAILABLE') return 3;
  return 1;
}

export async function runSession(input: RunSessionInput): Promise<RunSessionOutcome> {
  const { store, bus } = input;
  const sessions = new SessionManager({ store, bus, locksDir: input.locksDir });
  const created = await sessions.create(input.session);
  if (!created.ok)
    return { state: 'failed_to_start', error: created.error, exitCode: exitCodeFor(created.error) };
  const session = created.value;
  const runId = session.runId;

  // Stop requests are honoured from here on: before the engine exists they abort the wait/init.
  const early = new AbortController();
  let target: { requestStop(reason: string): Promise<unknown> } | null = null;
  let stopReason: string | null = null;
  const stopper = {
    requestStop: async (reason: string) => {
      stopReason ??= reason;
      early.abort(new Error(`shutdown: ${reason}`));
      return target?.requestStop(reason);
    },
  };
  const shutdown = new ShutdownController({
    runId,
    bus,
    engine: stopper,
    stopFile: stopFilePath(input.runsDir, runId),
    ...(input.stopPollMs !== undefined ? { pollMs: input.stopPollMs } : {}),
    ...(input.proc ? { proc: input.proc } : {}),
    ...(input.forceExit ? { forceExit: input.forceExit } : {}),
  });
  shutdown.install();
  let heartbeat: Heartbeat | null = null;
  let prepared: PreparedRun | null = null;
  try {
    if (input.startAt) {
      try {
        await new Scheduler({ bus }).waitUntil(runId, input.startAt, early.signal);
      } catch {
        return await stoppedBeforeStart(runId, stopReason ?? 'stop_requested');
      }
    }
    if (stopReason) return await stoppedBeforeStart(runId, stopReason);

    const prep = await (input.prepareRun ?? prepareRun)({ ...input.prepare, runId, bus });
    if (!prep.ok) {
      await sessions.failToStart(session, prep.error);
      return { state: 'failed_to_start', runId, error: prep.error, exitCode: exitCodeFor(prep.error) };
    }
    prepared = prep.value;
    const { engine, tracker } = prepared;
    heartbeat = new Heartbeat({
      runId,
      store,
      intervalMs: input.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS,
      onBeat: () => tracker.touch(),
    });
    heartbeat.start();
    target = engine;
    if (stopReason) void engine.requestStop(stopReason); // stop arrived during init
    input.onStarted?.(runId);
    const out = await engine.start(session);
    const error = engine.crashError ?? undefined;
    return {
      ...out,
      runId,
      exitCode: out.state === 'failed' ? 1 : 0,
      ...(error ? { error } : {}),
    };
  } catch (err) {
    // A failure outside the engine (e.g. heartbeat or store): never leave the session starting/running.
    const error = toNightGuardError(err, 'AGENT_RUN_FAILED', C, 'runSession', { runId });
    await store
      .update(runId, (s) => {
        if (s.session.state === 'starting') s.session.state = 'failed_to_start';
        else if (s.session.state === 'running' || s.session.state === 'stopping') s.session.state = 'failed';
        s.session.endedAt = new Date().toISOString();
      })
      .catch(() => undefined);
    return { state: 'failed', reason: `crashed: ${error.code}`, runId, error, exitCode: 1 };
  } finally {
    shutdown.dispose();
    await heartbeat?.stop();
    await prepared?.runtime.dispose().catch(() => undefined);
    await sessions.release(session.repositoryId, runId);
  }

  async function stoppedBeforeStart(id: RunId, reason: string): Promise<RunSessionOutcome> {
    await store.update(id, (s) => {
      s.session.state = 'stopped';
      s.session.endedAt = new Date().toISOString();
    });
    await store.flush();
    await bus.emit({
      runId: id,
      type: 'session.stopped',
      status: 'info',
      data: { reason, beforeStart: true },
    });
    return { state: 'stopped', reason, runId: id, exitCode: 0 };
  }
}
