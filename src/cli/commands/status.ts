import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AgentStatusRecord,
  AttemptRecord,
  NightGuardError,
  RunProgress,
  SessionState,
} from '../../contracts/index.js';
import { reportError } from '../../logging/Logger.js';
import { computeTaskSummary } from '../../reporting/TaskSummary.js';
import { defaultCliIo } from '../deps.js';
import type { CliDeps } from '../deps.js';
import { EXIT_NOT_FOUND, EXIT_OK, EXIT_STATE_CORRUPT } from '../exitCodes.js';
import type { ExitCode } from '../exitCodes.js';
import { loadValidatedRunState, resolveRunId, resolveRunsDir } from '../runLocator.js';

export interface StatusCommandOptions {
  runId?: string;
  history?: boolean;
  json?: boolean;
  watch?: boolean;
  runsDir?: string;
  configPath?: string;
}

const HEARTBEAT_STALE_MS = 60_000;
const ACTIVE_SESSION_STATES = new Set<SessionState>(['starting', 'running', 'recovering', 'stopping']);

interface HeartbeatFile {
  runId: string;
  pid: number;
  ts: string;
  activeTaskIds?: string[];
}

export interface StatusDisplayMeta {
  startedAt: string;
  endedAt?: string;
  totalTasks: number;
  heartbeatAgeMs?: number;
  lastError?: NightGuardError;
}

function readHeartbeat(runDir: string): HeartbeatFile | null {
  const hbPath = join(runDir, 'heartbeat.json');
  if (!existsSync(hbPath)) return null;
  try {
    return JSON.parse(readFileSync(hbPath, 'utf8')) as HeartbeatFile;
  } catch {
    return null;
  }
}

function readHistory(runDir: string): AttemptRecord[] {
  const histPath = join(runDir, 'history.jsonl');
  if (!existsSync(histPath)) return [];
  const raw = readFileSync(histPath, 'utf8');
  const records: AttemptRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line) as AttemptRecord);
    } catch (e) {
      reportError(e, undefined, {
        component: 'cli/status',
        operation: 'readHistory',
        details: { histPath },
      });
    }
  }
  return records;
}

export function buildRunProgress(
  runsDir: string,
  runId: string,
  nowMs = Date.now(),
):
  | {
      ok: true;
      progress: RunProgress;
      meta: StatusDisplayMeta;
      history: AttemptRecord[];
    }
  | {
      ok: false;
      exitCode: ExitCode;
      error: NightGuardError;
    } {
  const stateRes = loadValidatedRunState(runsDir, runId);
  if (!stateRes.ok) {
    const exitCode = stateRes.error.code === 'RUN_NOT_FOUND' ? EXIT_NOT_FOUND : EXIT_STATE_CORRUPT;
    return { ok: false, exitCode, error: stateRes.error };
  }

  const state = stateRes.value;
  const runDir = join(runsDir, runId);
  const hb = readHeartbeat(runDir);
  const summary = computeTaskSummary(state);

  const tasks = Object.values(state.tasks);
  const activeTaskIds = tasks
    .filter((t) => t.state === 'assigned' || t.state === 'running' || t.state === 'verifying')
    .map((t) => t.taskId);

  const isActive = ACTIVE_SESSION_STATES.has(state.session.state);
  let heartbeatAgeMs: number | undefined;
  let stale = false;

  if (hb?.ts) {
    heartbeatAgeMs = Math.max(0, nowMs - Date.parse(hb.ts));
    if (isActive && heartbeatAgeMs > HEARTBEAT_STALE_MS) {
      stale = true;
    }
  } else if (isActive) {
    const updatedAge = Math.max(0, nowMs - Date.parse(state.updatedAt));
    if (updatedAge > HEARTBEAT_STALE_MS) {
      stale = true;
    }
  }

  // Mark agents as stale when active run has stale agent update timestamp (F44)
  const agents: AgentStatusRecord[] = Object.values(state.agents).map((rec) => {
    const age = Math.max(0, nowMs - Date.parse(rec.updatedAt));
    if (isActive && rec.status === 'running' && age > HEARTBEAT_STALE_MS) {
      return { ...rec, status: 'stale' };
    }
    return rec;
  });

  let lastError: NightGuardError | undefined;
  for (const t of tasks) {
    if (t.lastError && (!lastError || t.lastError.occurredAt > lastError.occurredAt)) {
      lastError = t.lastError;
    }
  }
  for (const a of agents) {
    if (a.lastError && (!lastError || a.lastError.occurredAt > lastError.occurredAt)) {
      lastError = a.lastError;
    }
  }

  // Exact shared RunProgress contract shape (PR #2 C7 / INTEGRATION_MATRIX §7.3)
  const progress: RunProgress = {
    runId: state.session.runId,
    state: state.session.state,
    activeTaskIds,
    counts: summary.byState,
    agents,
    ...(hb?.ts ? { heartbeatAt: hb.ts } : {}),
    stale,
  };

  const meta: StatusDisplayMeta = {
    startedAt: state.session.startedAt,
    ...(state.session.endedAt ? { endedAt: state.session.endedAt } : {}),
    totalTasks: summary.total,
    ...(heartbeatAgeMs !== undefined ? { heartbeatAgeMs } : {}),
    ...(lastError ? { lastError } : {}),
  };

  return {
    ok: true,
    progress,
    meta,
    history: readHistory(runDir),
  };
}

function formatProgressText(
  progress: RunProgress,
  meta: StatusDisplayMeta,
  history: AttemptRecord[],
  showHistory: boolean,
): string {
  const lines: string[] = [];
  lines.push(`Run: ${progress.runId}`);
  lines.push(`State: ${progress.state}${progress.stale ? ' (STALE HEARTBEAT)' : ''}`);
  lines.push(`Started: ${meta.startedAt}${meta.endedAt ? `  Ended: ${meta.endedAt}` : ''}`);
  if (progress.heartbeatAt) {
    lines.push(
      `Heartbeat: ${progress.heartbeatAt} (age ${Math.round((meta.heartbeatAgeMs ?? 0) / 1000)}s${progress.stale ? ', STALE' : ''})`,
    );
  }
  lines.push(`Tasks (total ${meta.totalTasks}):`);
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
  if (meta.lastError) {
    lines.push(`Last error: [${meta.lastError.code}] ${meta.lastError.message}`);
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
  const cwd = deps.cwd ?? process.cwd();
  const env = deps.env ?? process.env;
  const io = deps.io ?? defaultCliIo;
  const runsDir = resolveRunsDir(cwd, options.runsDir, env['NIGHTGUARD_RUNS_DIR']);

  const runIdRes = resolveRunId(runsDir, options.runId);
  if (!runIdRes.ok) {
    if (options.json) {
      io.stdout(JSON.stringify({ ok: false, error: runIdRes.error }));
    } else {
      io.stderr(`[${runIdRes.error.code}] ${runIdRes.error.message}`);
    }
    return EXIT_NOT_FOUND;
  }

  const renderOnce = (): ExitCode => {
    const res = buildRunProgress(runsDir, runIdRes.value);
    if (!res.ok) {
      if (options.json) {
        io.stdout(JSON.stringify({ ok: false, error: res.error }));
      } else {
        io.stderr(`[${res.error.code}] ${res.error.message}`);
      }
      return res.exitCode;
    }

    if (options.json) {
      io.stdout(
        JSON.stringify(options.history ? { ...res.progress, history: res.history } : res.progress, null, 2),
      );
    } else {
      io.stdout(formatProgressText(res.progress, res.meta, res.history, Boolean(options.history)));
    }
    return EXIT_OK;
  };

  const firstCode = renderOnce();
  if (!options.watch || firstCode !== EXIT_OK) {
    return firstCode;
  }

  return await new Promise<ExitCode>((resolvePromise) => {
    const timer = setInterval(() => {
      const res = buildRunProgress(runsDir, runIdRes.value);
      if (!res.ok) {
        clearInterval(timer);
        resolvePromise(res.exitCode);
        return;
      }
      io.stdout('---');
      if (options.json) {
        io.stdout(JSON.stringify(res.progress));
      } else {
        io.stdout(formatProgressText(res.progress, res.meta, res.history, Boolean(options.history)));
      }
      if (!ACTIVE_SESSION_STATES.has(res.progress.state)) {
        clearInterval(timer);
        resolvePromise(EXIT_OK);
      }
    }, 3000);

    process.once('SIGINT', () => {
      clearInterval(timer);
      resolvePromise(EXIT_OK);
    });
  });
}
