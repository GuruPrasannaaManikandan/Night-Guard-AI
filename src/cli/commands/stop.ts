import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SessionState } from '../../contracts/index.js';
import { reportError } from '../../logging/Logger.js';
import { defaultCliIo, type CliDeps } from '../deps.js';
import { EXIT_FAILED, EXIT_NOT_FOUND, EXIT_OK, type ExitCode } from '../exitCodes.js';
import { resolveRunId, resolveRunsDir } from '../runLocator.js';

export interface StopCommandOptions {
  runId?: string;
  json?: boolean;
  runsDir?: string;
}

const STOPPED_STATES = new Set<SessionState>(['stopped', 'completed', 'failed', 'failed_to_start']);

function isRunStopped(runDir: string): boolean {
  const eventsPath = join(runDir, 'events.jsonl');
  if (existsSync(eventsPath)) {
    try {
      const content = readFileSync(eventsPath, 'utf8');
      if (content.includes('"session.stopped"') || content.includes('"session.completed"')) {
        return true;
      }
    } catch (e) {
      reportError(e, undefined, { component: 'cli/stop', operation: 'isRunStopped', details: { eventsPath } });
    }
  }

  const statePath = join(runDir, 'state.json');
  if (existsSync(statePath)) {
    try {
      const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as {
        session?: { state?: SessionState };
      };
      if (parsed.session?.state && STOPPED_STATES.has(parsed.session.state)) {
        return true;
      }
    } catch {
      return false;
    }
  }

  return false;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runStopCommand(
  options: StopCommandOptions,
  deps: CliDeps = {},
): Promise<ExitCode> {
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

  const runId = runIdRes.value;
  const runDir = join(runsDir, runId);
  const stopFilePath = join(runDir, 'STOP');

  writeFileSync(
    stopFilePath,
    JSON.stringify({ runId, requestedAt: new Date().toISOString(), requestedBy: 'nightguard stop' }),
    'utf8',
  );

  if (deps.workflowEngine?.requestStop) {
    await deps.workflowEngine.requestStop('nightguard stop');
  }

  const timeoutMs = deps.stopTimeoutMs ?? 60_000;
  const pollMs = deps.stopPollIntervalMs ?? 250;
  const deadline = Date.now() + timeoutMs;

  let stopped = isRunStopped(runDir);
  while (!stopped && Date.now() < deadline) {
    await sleep(pollMs);
    stopped = isRunStopped(runDir);
  }

  if (options.json) {
    io.stdout(
      JSON.stringify({
        ok: stopped,
        runId,
        stopFilePath,
        stopped,
      }),
    );
  } else if (stopped) {
    io.stdout(`Run ${runId} stopped cleanly (STOP signal acknowledged).`);
  } else {
    io.stderr(
      `STOP file written to ${stopFilePath}, but run ${runId} did not emit session.stopped within ${Math.round(timeoutMs / 1000)}s.`,
    );
  }

  return stopped ? EXIT_OK : EXIT_FAILED;
}
