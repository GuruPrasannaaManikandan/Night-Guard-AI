/** What the commands have in common: where runs are, how errors are printed and which exit code they get. */
import { resolve } from 'node:path';
import { ConfigLoader } from '../config/index.js';
import type { ConfigCliOverrides } from '../config/index.js';
import type { NightGuardError, Result, RunId } from '../contracts/common.js';
import type { NightGuardConfig } from '../contracts/config.js';
import type { SessionState } from '../contracts/orchestration.js';
import type { RunState } from '../contracts/persistence.js';
import { exitCodeFor } from '../orchestration/index.js';
import type { RunSessionOutcome } from '../orchestration/index.js';
import { FileStateStore } from '../persistence/FileStateStore.js';
import { defaultCliIo, type CliDeps, type CliIo } from './deps.js';
import { EXIT_SIGINT, type ExitCode } from './exitCodes.js';

/** States of a session whose process should be alive. */
export const LIVE_SESSION_STATES: readonly SessionState[] = ['starting', 'running', 'stopping', 'recovering'];

export interface GlobalOptions {
  configPath?: string;
  runsDir?: string;
  logLevel?: 'debug' | 'info' | 'warn' | 'error';
  json?: boolean;
}

export interface CommandEnv {
  cwd: string;
  env: Record<string, string | undefined>;
  io: CliIo;
}
export const commandEnv = (deps: CliDeps): CommandEnv => ({
  cwd: deps.cwd ?? process.cwd(),
  env: deps.env ?? process.env,
  io: deps.io ?? defaultCliIo,
});

export function loadConfig(
  { cwd, env }: CommandEnv,
  o: GlobalOptions,
  overrides: ConfigCliOverrides = {},
): Result<NightGuardConfig> {
  return new ConfigLoader().load({
    cwd,
    env,
    cli: {
      ...overrides,
      ...(o.configPath ? { configPath: o.configPath } : {}),
      ...(o.runsDir ? { runsDir: o.runsDir } : {}),
      ...(o.logLevel ? { logLevel: o.logLevel } : {}),
    },
    allowMissingDefault: false,
  });
}

/** --runs-dir, NIGHTGUARD_RUNS_DIR, `logging.runsDir`, `runs`. Works without a (valid) configuration file. */
export function runsDirOf(c: CommandEnv, o: GlobalOptions): string {
  const config = loadConfig(c, o);
  const fallback = o.runsDir || c.env.NIGHTGUARD_RUNS_DIR || 'runs'; // an empty variable counts as unset
  return resolve(c.cwd, config.ok ? config.value.logging.runsDir : fallback);
}

export const loadRun = (runsDir: string, runId: RunId): Promise<Result<RunState>> =>
  new FileStateStore({ runsDir }).load(runId);

/** Prints a failure the way every command does and returns its exit code (doc 04 §4.1). */
export function reportFailure(io: CliIo, error: NightGuardError, json?: boolean, code?: ExitCode): ExitCode {
  if (json) io.stdout(JSON.stringify({ ok: false, error }));
  else io.stderr(`[${error.code}] ${error.message}`);
  return code ?? (exitCodeFor(error) as ExitCode);
}

/** Tells the user how a session ended. Ctrl+C is 130 for the CLI, although the session stopped cleanly. */
export function reportOutcome(io: CliIo, out: RunSessionOutcome, json?: boolean): ExitCode {
  const code = (out.state === 'stopped' && out.reason === 'SIGINT' ? EXIT_SIGINT : out.exitCode) as ExitCode;
  if (json) {
    io.stdout(JSON.stringify({ ...out, exitCode: code }));
    return code;
  }
  if (out.state === 'failed_to_start') {
    io.stderr(`Run ${out.runId ?? ''} did not start: [${out.error.code}] ${out.error.message}`);
    return code;
  }
  const say = code === 0 ? io.stdout : io.stderr;
  say(`Run ${out.runId} ${out.state} (${out.reason})`);
  if (out.unpublished) say(`  Accepted, but without a pull request: ${out.unpublished.join(', ')}`);
  if (out.failedWorkflows) say(`  Failed workflows: ${out.failedWorkflows.join(', ')}`);
  if (out.reportError) say(`  The report could not be written: ${out.reportError.message}`);
  else say(`  Report: nightguard report --run-id ${out.runId}`);
  if (out.state === 'stopped') say(`  Continue: nightguard resume --run-id ${out.runId}`);
  return code;
}
