/** `nightguard status` (F91): the persisted state of a run, never a guess. */
import type { NightGuardError, Result } from '../../contracts/common.js';
import type { RunProgress, SessionState } from '../../contracts/orchestration.js';
import type { AttemptRecord } from '../../contracts/persistence.js';
import { ok } from '../../core/errors.js';
import { StatusProvider, fileHeartbeatReader } from '../../orchestration/index.js';
import { FileStateStore } from '../../persistence/FileStateStore.js';
import type { CliDeps } from '../deps.js';
import { EXIT_NOT_FOUND, EXIT_OK, type ExitCode } from '../exitCodes.js';
import { resolveRunId } from '../runLocator.js';
import { commandEnv, reportFailure, runsDirOf, type GlobalOptions } from '../shared.js';

export interface StatusCommandOptions extends GlobalOptions {
  runId?: string;
  history?: boolean;
  watch?: boolean;
}

const ACTIVE_SESSION_STATES = new Set<SessionState>(['starting', 'running', 'recovering', 'stopping']);

/** RunProgress (F76) and what else the command shows, all from the persisted state. */
export interface RunStatus extends RunProgress {
  startedAt: string;
  endedAt?: string;
  totalTasks: number;
  heartbeatAgeMs?: number;
  lastError?: NightGuardError;
}

export async function buildRunStatus(
  runsDir: string,
  runId: string,
  now = Date.now(),
): Promise<Result<{ status: RunStatus; history: AttemptRecord[] }>> {
  const store = new FileStateStore({ runsDir });
  const loaded = await store.load(runId);
  if (!loaded.ok) return loaded;
  const progress = await new StatusProvider({
    store: { load: async () => loaded },
    readHeartbeat: fileHeartbeatReader(runsDir),
    now: () => now,
  }).status(runId);
  if (!progress.ok) return progress;
  const { session, tasks } = loaded.value;
  const errors = [...Object.values(tasks), ...progress.value.agents].flatMap((x) => x.lastError ?? []);
  const lastError = errors.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt)).at(-1);
  const { heartbeatAt } = progress.value;
  return ok({
    status: {
      ...progress.value,
      startedAt: session.startedAt,
      ...(session.endedAt ? { endedAt: session.endedAt } : {}),
      totalTasks: Object.keys(tasks).length,
      ...(heartbeatAt ? { heartbeatAgeMs: Math.max(0, now - Date.parse(heartbeatAt)) } : {}),
      ...(lastError ? { lastError } : {}),
    },
    history: await store.listHistory({ runId }),
  });
}

function formatProgressText(progress: RunStatus, history: AttemptRecord[], showHistory: boolean): string {
  const lines: string[] = [];
  lines.push(`Run: ${progress.runId}`);
  lines.push(`State: ${progress.state}${progress.stale ? ' (STALE HEARTBEAT)' : ''}`);
  lines.push(`Started: ${progress.startedAt}${progress.endedAt ? `  Ended: ${progress.endedAt}` : ''}`);
  if (progress.heartbeatAt) {
    lines.push(
      `Heartbeat: ${progress.heartbeatAt} (age ${Math.round((progress.heartbeatAgeMs ?? 0) / 1000)}s${progress.stale ? ', STALE' : ''})`,
    );
  }
  lines.push(`Tasks (total ${progress.totalTasks}):`);
  for (const [stateName, count] of Object.entries(progress.counts)) {
    if (count > 0) {
      lines.push(`  ${stateName}: ${count}`);
    }
  }
  if (progress.activeTaskIds.length > 0) {
    lines.push(`Active tasks: ${progress.activeTaskIds.join(', ')}`);
  }
  if (progress.agents.length > 0) {
    lines.push('Agents:');
    for (const a of progress.agents) {
      lines.push(`  ${a.agentId}: ${a.status}${a.currentTaskId ? ` (task ${a.currentTaskId})` : ''}`);
    }
  }
  if (progress.lastError) {
    lines.push(`Last error: [${progress.lastError.code}] ${progress.lastError.message}`);
  }
  if (showHistory) {
    lines.push('');
    lines.push(`Attempt history (${history.length}):`);
    for (const h of history) {
      lines.push(
        `  ${h.startedAt} task=${h.taskId} attempt=${h.attempt} stage=${h.stage} status=${h.status}`,
      );
    }
  }
  return lines.join('\n');
}

export async function runStatusCommand(options: StatusCommandOptions, deps: CliDeps = {}): Promise<ExitCode> {
  const c = commandEnv(deps);
  const { io } = c;
  const runsDir = runsDirOf(c, options);
  const id = resolveRunId(runsDir, options.runId);
  if (!id.ok) return reportFailure(io, id.error, options.json, EXIT_NOT_FOUND);

  const show = async (): Promise<{ code: ExitCode; active: boolean }> => {
    const r = await buildRunStatus(runsDir, id.value);
    if (!r.ok) return { code: reportFailure(io, r.error, options.json), active: false };
    const { status, history } = r.value;
    if (options.json) {
      const out = options.history ? { ...status, history } : status;
      io.stdout(JSON.stringify(out, null, options.watch ? 0 : 2)); // --watch: one line per state
    } else io.stdout(formatProgressText(status, history, Boolean(options.history)));
    return { code: EXIT_OK, active: ACTIVE_SESSION_STATES.has(status.state) };
  };

  let interrupted = false;
  const onInterrupt = () => (interrupted = true);
  if (options.watch) process.once('SIGINT', onInterrupt);
  try {
    for (;;) {
      const { code, active } = await show();
      if (!options.watch || !active || interrupted) return code;
      for (let i = 0; i < 12 && !interrupted; i++) await new Promise((r) => setTimeout(r, 250));
      if (interrupted) return EXIT_OK;
      if (!options.json) io.stdout('---');
    }
  } finally {
    process.off('SIGINT', onInterrupt);
  }
}
