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
 *   side workflows         (PR monitoring, dependencies, flaky tests: short and read-only, before the engine;
 *                           without `tech_debt` they are the whole session and Omega is not started)
 *   WorkflowEngine.start   (completed ⇒ 0, stopped ⇒ 0 (doc 01 §4.8), failed ⇒ 1; also 1 when an accepted
 *                           repair has no pull request: `unpublished` names the tasks, C23)
 *   final report           (written again from the final state: the reporter agent runs before the session ends)
 *   finally                heartbeat stopped, signal handlers removed, lock released
 *
 * Exit codes follow doc 04 §4.1 (the CLI may override them). The session never stays `starting` or
 * `running` when this function returns; every path is covered by tests/orchestration/runSession.test.ts.
 *
 * resumeSession — the same for `nightguard resume` (proposals C14, C22): lock → RecoveryService.plan →
 * `recovering` → prepareRun → heartbeat → WorkflowEngine.resume, with the same shutdown handling and
 * cleanup. The CLI calls neither `plan` nor `apply` itself, except `plan` for `resume --dry-run`.
 */
import type { NightGuardError, Result, RunId } from '../contracts/common.js';
import type { EventBus } from '../contracts/events.js';
import type { MaintenanceSession, WorkflowKind } from '../contracts/orchestration.js';
import type { RecoveryRecord, StateStore } from '../contracts/persistence.js';
import { NightGuardFailure, fail, makeError, ok, toNightGuardError } from '../core/errors.js';
import { Heartbeat, HEARTBEAT_INTERVAL_MS } from '../runtime/Heartbeat.js';
import { Scheduler } from '../runtime/Scheduler.js';
import { SessionManager } from '../runtime/SessionManager.js';
import type { CreateSessionInput } from '../runtime/SessionManager.js';
import { ShutdownController, clearStopFile, stopFilePath } from '../runtime/ShutdownController.js';
import { prepareRun } from './composition.js';
import type { PrepareRunInput, PreparedRun } from './composition.js';
import type { EngineOutcome, WorkflowEngine } from './WorkflowEngine.js';

const C = 'orchestration/runSession';

/** A workflow next to the tech-debt engine (`workflows` in the configuration). It changes nothing outside runs/. */
export interface SideWorkflow {
  kind: Exclude<WorkflowKind, 'tech_debt'>;
  run(signal: AbortSignal): Promise<Result<unknown>>;
}

/** What a new run and a resumed run both need. */
interface SessionRuntimeInput {
  store: StateStore;
  bus: EventBus;
  /** <repo>/.nightguard/locks */
  locksDir: string;
  /** <repo>/.nightguard/runs (STOP file location) */
  runsDir: string;
  prepare: Omit<PrepareRunInput, 'runId' | 'bus'>;
  /** Run when the session's options name them. */
  sideWorkflows?: SideWorkflow[];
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

export interface RunSessionInput extends SessionRuntimeInput {
  session: CreateSessionInput;
  /** Parsed `--start-at` (Scheduler.parseStartAt, CONFIG_INVALID handled by the CLI before this call). */
  startAt?: Date;
}

export interface ResumeSessionInput extends SessionRuntimeInput {
  runId: RunId;
  /** Of the connected repository: the lock is taken before the (possibly corrupt) state is trusted. */
  repositoryId: string;
  /** The recovery plan, before it is applied (the CLI prints it). */
  onPlanned?: (record: RecoveryRecord) => void;
}

export type RunSessionOutcome =
  | { state: 'failed_to_start'; runId?: RunId; error: NightGuardError; exitCode: number }
  | (EngineOutcome & {
      runId: RunId;
      exitCode: number;
      error?: NightGuardError;
      failedWorkflows?: WorkflowKind[];
      /** The final report could not be written. */
      reportError?: NightGuardError;
    });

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
  return drive(input, sessions, created.value, {
    ...(input.startAt ? { startAt: input.startAt } : {}),
    launch: (engine, session) => engine.start(session),
    initFailed: (session, error) => sessions.failToStart(session, error),
    exitCode: () => 1,
  });
}

export async function resumeSession(input: ResumeSessionInput): Promise<RunSessionOutcome> {
  const { store, bus, runId, repositoryId } = input;
  const refused = (error: NightGuardError): RunSessionOutcome => ({
    state: 'failed_to_start',
    runId,
    error,
    exitCode: exitCodeFor(error),
  });
  const unsafe = (message: string) => makeError('RECOVERY_UNSAFE', message, C, 'resumeSession', { runId });
  const recovery = input.prepare.services.recovery;
  if (!recovery) return refused(unsafe('no RecoveryService is configured'));

  const sessions = new SessionManager({ store, bus, locksDir: input.locksDir });
  const locked = await sessions.lockForResume(repositoryId, runId);
  if (!locked.ok) return refused(locked.error);
  let session: MaintenanceSession;
  let record: RecoveryRecord;
  try {
    // Until the plan succeeds the persisted run is left exactly as it was found.
    const found = await store.load(runId);
    const problem = found.ok
      ? found.value.session.repositoryId === repositoryId
        ? null
        : unsafe(`run ${runId} belongs to repository ${found.value.session.repositoryId}`)
      : found.error.code === 'STATE_CORRUPT'
        ? null // plan() may rebuild it from a checkpoint
        : found.error;
    const planned = problem ? null : await recovery.plan(runId);
    const refusal =
      problem ??
      (planned && !planned.ok ? planned.error : null) ??
      (planned?.ok && planned.value.outcome === 'failed' ? unsafe('the recovery plan failed') : null);
    if (refusal || !planned?.ok) {
      await sessions.release(repositoryId, runId);
      return refused(refusal ?? unsafe('no recovery plan'));
    }
    record = planned.value;
    input.onPlanned?.(record);
    await clearStopFile(input.runsDir, runId);
    session = await sessions.markRecovering(runId);
  } catch (err) {
    await sessions.release(repositoryId, runId);
    return refused(toNightGuardError(err, 'RECOVERY_UNSAFE', C, 'resumeSession', { runId }));
  }
  return drive(input, sessions, session, {
    launch: (engine, s) => engine.resume(s, record),
    // Nothing was applied yet: the run stays resumable instead of becoming `failed_to_start`.
    initFailed: async (_session, error) => {
      await store.update(runId, (s) => {
        s.session.state = 'interrupted';
      });
      await bus.emit({
        runId,
        type: 'session.failed_to_start',
        status: 'failed',
        error,
        data: { error: { code: error.code } },
      });
    },
    exitCode: exitCodeFor,
  });
}

interface DriveMode {
  startAt?: Date;
  launch(engine: WorkflowEngine, session: MaintenanceSession): Promise<EngineOutcome>;
  initFailed(session: MaintenanceSession, error: NightGuardError): Promise<void>;
  /** Exit code of a run that ended `failed` with a known error. */
  exitCode(error: NightGuardError): number;
}

/** Runs a session whose lock is already held, until it ends; always cleans up. */
async function drive(
  input: SessionRuntimeInput,
  sessions: SessionManager,
  session: MaintenanceSession,
  mode: DriveMode,
): Promise<RunSessionOutcome> {
  const { store, bus } = input;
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
  // For `resume` and scripts: the process that owns the run (matrix §6.2). It holds the lock by now.
  await store.writeArtifact(runId, 'pid.json', { pid: process.pid, startedAt: new Date().toISOString() });
  let heartbeat: Heartbeat | null = null;
  let prepared: PreparedRun | null = null;
  try {
    if (mode.startAt) {
      try {
        await new Scheduler({ bus }).waitUntil(runId, mode.startAt, early.signal);
      } catch {
        return await stoppedBeforeStart(runId, stopReason ?? 'stop_requested');
      }
    }
    if (stopReason) return await stoppedBeforeStart(runId, stopReason);

    const failedWorkflows = await runSideWorkflows(input, runId, session.options.workflows, early.signal);
    if (stopReason) return await stoppedBeforeStart(runId, stopReason);
    if (!session.options.workflows.includes('tech_debt')) {
      input.onStarted?.(runId);
      return await endWithoutEngine(failedWorkflows);
    }

    const prep = await (input.prepareRun ?? prepareRun)({ ...input.prepare, runId, bus });
    if (!prep.ok) {
      await mode.initFailed(session, prep.error);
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
    const out = await mode.launch(engine, session);
    const error = engine.crashError ?? undefined;
    const report = await writeFinalReport(input.prepare.services, runId);
    const incomplete = out.unpublished || failedWorkflows.length > 0 || !report.ok;
    return {
      ...out,
      runId,
      exitCode: out.state !== 'failed' ? (incomplete ? 1 : 0) : error ? mode.exitCode(error) : 1,
      ...(error ? { error } : {}),
      ...(failedWorkflows.length ? { failedWorkflows } : {}),
      ...(report.ok ? {} : { reportError: report.error }),
    };
  } catch (err) {
    // A failure outside the engine (e.g. heartbeat or store): never leave the session starting/running.
    const error = toNightGuardError(err, 'AGENT_RUN_FAILED', C, 'runSession', { runId });
    await store
      .update(runId, (s) => {
        if (s.session.state === 'starting') s.session.state = 'failed_to_start';
        else if (['running', 'stopping', 'recovering'].includes(s.session.state)) s.session.state = 'failed';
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

  /** A session of side workflows only. */
  async function endWithoutEngine(failedWorkflows: WorkflowKind[]): Promise<RunSessionOutcome> {
    const state = failedWorkflows.length ? 'failed' : 'completed';
    await store.update(runId, (s) => {
      s.session.state = state;
      s.session.endedAt = new Date().toISOString();
    });
    await store.writeCheckpoint(runId, 'periodic');
    await bus.emit({
      runId,
      type: 'session.completed',
      status: failedWorkflows.length ? 'failed' : 'succeeded',
      data: { summary: { state, reason: 'workflows_done', failedWorkflows } },
    });
    const report = await writeFinalReport(input.prepare.services, runId);
    return {
      state,
      reason: 'workflows_done',
      runId,
      exitCode: failedWorkflows.length || !report.ok ? 1 : 0,
      ...(failedWorkflows.length ? { failedWorkflows } : {}),
      ...(report.ok ? {} : { reportError: report.error }),
    };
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

/** Runs the selected side workflows one after the other and records each result; returns those that failed. */
async function runSideWorkflows(
  input: SessionRuntimeInput,
  runId: RunId,
  selected: readonly WorkflowKind[],
  signal: AbortSignal,
): Promise<WorkflowKind[]> {
  const { store } = input;
  const failed: WorkflowKind[] = [];
  for (const w of input.sideWorkflows ?? []) {
    if (!selected.includes(w.kind) || signal.aborted) continue;
    const loaded = await store.load(runId);
    if (!loaded.ok) throw new NightGuardFailure(loaded.error);
    if (loaded.value.workflows.some((x) => x.kind === w.kind && x.state === 'completed')) continue; // resumed run
    const result = await w
      .run(signal)
      .catch((err: unknown): Result<never> =>
        fail(toNightGuardError(err, 'AGENT_RUN_FAILED', C, w.kind, { runId })),
      );
    await store.update(runId, (s) => {
      s.workflows = s.workflows.filter((x) => x.kind !== w.kind);
      s.workflows.push({
        workflowId: `${runId}:${w.kind}`,
        runId,
        kind: w.kind,
        state: result.ok ? 'completed' : 'failed',
        taskIds: [],
        ...(result.ok ? {} : { error: result.error }),
      });
    });
    if (!result.ok) failed.push(w.kind);
  }
  return failed;
}

async function writeFinalReport(
  services: PrepareRunInput['services'],
  runId: RunId,
): Promise<Result<string[]>> {
  try {
    const report = await services.reportBuilder.build(runId);
    if (!report.ok) return report;
    const written = await services.reportRenderer.renderAll(report.value);
    return written.ok ? ok(written.value) : written;
  } catch (err) {
    return fail(toNightGuardError(err, 'REPORT_WRITE_FAILED', C, 'writeFinalReport', { runId }));
  }
}
