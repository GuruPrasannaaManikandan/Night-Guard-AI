/**
 * CommandRunner — doc 03 §2.1 (F54/F55/F78). Node child_process, shell:false, timeout with SIGTERM then
 * SIGKILL after 10 s, stdout/stderr streamed to capped files, minimal environment without tokens.
 * (execa/string-argv from the doc are replaced by built-ins to keep the dependency set unchanged.)
 */
import { spawn } from 'node:child_process';
import { createWriteStream, promises as fs } from 'node:fs';
import type { WriteStream } from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import type { CommandResult } from '../contracts/verification.js';
import { makeError, NightGuardFailure } from '../core/errors.js';

const C = 'verification/CommandRunner';

export interface CommandSpec {
  id: string;
  argv: string[];
  cwd: string;
  timeoutSec: number;
  env?: Record<string, string>;
  logDir: string;
  /** Passed through unfiltered: SONAR_TOKEN for the scanner only. */
  secretEnv?: Record<string, string>;
}
export interface CommandRunner {
  run(spec: CommandSpec, signal?: AbortSignal): Promise<CommandResult>;
}

export const OUTPUT_CAP_BYTES = 10 * 1024 * 1024;
const META = /[;|&><$`]/;
const SECRET_ENV = /^(GITHUB_TOKEN|SONAR_TOKEN|.*_API_KEY|TIRION_CREDENTIALS_JSON|OMEGA_STORE_KEY)$/i;

const invalid = (msg: string, command?: string) =>
  new NightGuardFailure(
    makeError('CONFIG_INVALID', msg, C, 'parseCommand', command ? { details: { command } } : {}),
  );

/** Splits a config command string (quotes supported); shell metacharacters ⇒ CONFIG_INVALID. */
export function parseCommand(cmd: string): string[] {
  if (META.test(cmd)) throw invalid(`command contains shell metacharacters: ${cmd}`, cmd);
  const argv: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let has = false;
  for (const ch of cmd) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || cur) argv.push(cur);
      cur = '';
      has = false;
    } else cur += ch;
  }
  if (quote) throw invalid(`unterminated quote in command: ${cmd}`, cmd);
  if (has || cur) argv.push(cur);
  if (argv.length === 0) throw invalid('empty command');
  return argv;
}

/** Minimal child env: PATH, HOME, CI=1 (+ Windows essentials). Never forwards tokens. */
export function minimalEnv(extra: Record<string, string> = {}): Record<string, string> {
  const pick = ['PATH', 'Path', 'HOME'];
  if (process.platform === 'win32') {
    pick.push(
      'SystemRoot',
      'SYSTEMROOT',
      'PATHEXT',
      'USERPROFILE',
      'TEMP',
      'TMP',
      'APPDATA',
      'LOCALAPPDATA',
      'ComSpec',
    );
  }
  const env: Record<string, string> = { CI: '1' };
  for (const k of pick) if (process.env[k] !== undefined) env[k] = process.env[k]!;
  for (const [k, v] of Object.entries(extra)) if (!SECRET_ENV.test(k)) env[k] = v;
  return env;
}

function pipeCapped(src: Readable | null, dst: WriteStream, cap: number): Promise<void> {
  return new Promise((resolve) => {
    if (!src) return void dst.end(resolve);
    let written = 0;
    let truncated = false;
    src.on('data', (chunk: Buffer) => {
      if (truncated) return;
      const room = cap - written;
      if (chunk.length <= room) {
        dst.write(chunk);
        written += chunk.length;
        return;
      }
      dst.write(chunk.subarray(0, room));
      dst.write(`\n[nightguard: output truncated at ${cap} bytes]\n`);
      truncated = true;
    });
    src.on('close', () => dst.end(resolve));
    src.on('error', () => dst.end(resolve));
  });
}

export class NodeCommandRunner implements CommandRunner {
  constructor(
    private readonly capBytes = OUTPUT_CAP_BYTES,
    private readonly forceKillAfterMs = 10_000,
  ) {}

  async run(spec: CommandSpec, signal?: AbortSignal): Promise<CommandResult> {
    if (spec.argv.length === 0 || spec.argv.some((a) => a.includes('\0'))) {
      throw new NightGuardFailure(makeError('CONFIG_INVALID', 'empty argv or NUL in argv', C, 'run'));
    }
    await fs.mkdir(spec.logDir, { recursive: true });
    const stdoutPath = path.join(spec.logDir, `${spec.id}.stdout.log`);
    const stderrPath = path.join(spec.logDir, `${spec.id}.stderr.log`);
    const out = createWriteStream(stdoutPath);
    const errS = createWriteStream(stderrPath);
    const start = Date.now();
    let timedOut = false;
    let spawnError: Error | undefined;

    const child = spawn(spec.argv[0]!, spec.argv.slice(1), {
      cwd: spec.cwd,
      shell: false,
      env: { ...minimalEnv(spec.env), ...(spec.secretEnv ?? {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const pipes = Promise.all([
      pipeCapped(child.stdout, out, this.capBytes),
      pipeCapped(child.stderr, errS, this.capBytes),
    ]);
    let killTimer: NodeJS.Timeout | undefined;
    const kill = () => {
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), this.forceKillAfterMs);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, spec.timeoutSec * 1000);
    const onAbort = () => kill();
    signal?.addEventListener('abort', onAbort, { once: true });

    const { code, sig } = await new Promise<{ code: number | null; sig: NodeJS.Signals | null }>(
      (resolve) => {
        child.on('error', (e) => {
          spawnError = e;
          resolve({ code: null, sig: null });
        });
        child.on('close', (c, s) => resolve({ code: c, sig: s }));
      },
    );
    clearTimeout(timer);
    if (killTimer) clearTimeout(killTimer);
    signal?.removeEventListener('abort', onAbort);
    await pipes;
    if (spawnError) await fs.appendFile(stderrPath, `[nightguard] spawn failed: ${spawnError.message}\n`);
    return {
      command: spec.argv.join(' '),
      cwd: spec.cwd,
      // A killed process reports no exit code: on Windows `close` gives exit 1 after kill, so normalise.
      exitCode: timedOut || signal?.aborted ? null : code,
      ...(sig ? { signal: sig } : timedOut ? { signal: 'SIGTERM' } : {}),
      durationMs: Date.now() - start,
      stdoutPath,
      stderrPath,
      timedOut,
    };
  }
}
