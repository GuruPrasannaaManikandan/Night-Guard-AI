/** `nightguard stop` (F77): writes the STOP file and waits until the run has ended. */
import type { SessionState } from '../../contracts/orchestration.js';
import { isPidAlive, stopFilePath, writeStopFile } from '../../orchestration/index.js';
import type { CliDeps } from '../deps.js';
import { EXIT_FAILED, EXIT_NOT_FOUND, EXIT_OK, type ExitCode } from '../exitCodes.js';
import { resolveRunId } from '../runLocator.js';
import { commandEnv, loadRun, reportFailure, runsDirOf, type GlobalOptions } from '../shared.js';

export interface StopCommandOptions extends GlobalOptions {
  runId?: string;
}

const LIVE: readonly SessionState[] = ['starting', 'running', 'stopping', 'recovering'];

export async function runStopCommand(o: StopCommandOptions, deps: CliDeps = {}): Promise<ExitCode> {
  const c = commandEnv(deps);
  const { io } = c;
  const runsDir = runsDirOf(c, o);
  const id = resolveRunId(runsDir, o.runId);
  if (!id.ok) return reportFailure(io, id.error, o.json, EXIT_NOT_FOUND);
  const runId = id.value;
  const before = await loadRun(runsDir, runId);
  if (!before.ok) return reportFailure(io, before.error, o.json);
  const answer = (ok: boolean, state: SessionState, text: string): ExitCode => {
    if (o.json)
      io.stdout(
        JSON.stringify({ ok, runId, state, stopped: ok, stopFilePath: stopFilePath(runsDir, runId) }),
      );
    else (ok ? io.stdout : io.stderr)(text);
    return ok ? EXIT_OK : EXIT_FAILED;
  };
  const { state, host } = before.value.session;
  if (!LIVE.includes(state)) return answer(true, state, `Run ${runId} is not running (${state}).`);
  if (!isPidAlive(host.pid))
    return answer(
      false,
      state,
      `Run ${runId} is recorded as ${state}, but its process (pid ${host.pid}) is gone. Continue it with: nightguard resume --run-id ${runId}`,
    );

  await writeStopFile(runsDir, runId);
  const timeoutMs = deps.stopTimeoutMs ?? 60_000;
  for (const end = Date.now() + timeoutMs; Date.now() < end;) {
    const now = await loadRun(runsDir, runId);
    if (now.ok && !LIVE.includes(now.value.session.state))
      return answer(true, now.value.session.state, `Run ${runId} stopped (${now.value.session.state}).`);
    await new Promise((r) => setTimeout(r, deps.stopPollIntervalMs ?? 250));
  }
  return answer(
    false,
    state,
    `Run ${runId} did not stop within ${Math.round(timeoutMs / 1000)} s; the request stays in place.`,
  );
}
