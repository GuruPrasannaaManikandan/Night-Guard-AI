import { createWriteStream, promises as fs, type WriteStream } from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { execa } from 'execa';
import { parseArgsStringToArgv } from 'string-argv';
import { ngError, NightGuardException } from '../contracts/common.js';
import type { CommandResult } from '../contracts/verification.js';

export interface CommandSpec { id: string; argv: string[]; cwd: string; timeoutSec: number; env?: Record<string, string>; logDir: string; /** Passed through unfiltered (e.g. SONAR_TOKEN for the scanner only). */ secretEnv?: Record<string, string>; }
export interface CommandRunner { run(spec: CommandSpec, signal?: AbortSignal): Promise<CommandResult>; }

export const OUTPUT_CAP_BYTES = 10 * 1024 * 1024;
const META = /[;|&><$`]/;
const SECRET_ENV = /^(GITHUB_TOKEN|SONAR_TOKEN|.*_API_KEY|TIRION_CREDENTIALS_JSON|OMEGA_STORE_KEY)$/i;

/** Splits a config command string; rejects shell metacharacters with CONFIG_INVALID. */
export function parseCommand(cmd: string): string[] {
  if (META.test(cmd)) {
    throw new NightGuardException(ngError('CONFIG_INVALID', 'config', `command contains shell metacharacters: ${cmd}`,
      { component: 'verification/CommandRunner', operation: 'parseCommand', details: { command: cmd } }));
  }
  const argv = parseArgsStringToArgv(cmd);
  if (argv.length === 0) {
    throw new NightGuardException(ngError('CONFIG_INVALID', 'config', 'empty command', { component: 'verification/CommandRunner', operation: 'parseCommand' }));
  }
  return argv;
}

/** Minimal child env: PATH, HOME, CI=1 (+ Windows essentials). Never forwards tokens. */
export function minimalEnv(extra: Record<string, string> = {}): Record<string, string> {
  const pick = ['PATH', 'Path', 'HOME'];
  if (process.platform === 'win32') pick.push('SystemRoot', 'SYSTEMROOT', 'PATHEXT', 'USERPROFILE', 'TEMP', 'TMP', 'APPDATA', 'LOCALAPPDATA', 'ComSpec');
  const env: Record<string, string> = { CI: '1' };
  for (const k of pick) if (process.env[k] !== undefined) env[k] = process.env[k]!;
  for (const [k, v] of Object.entries(extra)) if (!SECRET_ENV.test(k)) env[k] = v;
  return env;
}

function pipeCapped(src: Readable | null | undefined, dst: WriteStream, cap: number): Promise<void> {
  return new Promise((resolve) => {
    if (!src) { dst.end(resolve); return; }
    let written = 0, truncated = false;
    src.on('data', (chunk: Buffer) => {
      if (truncated) return;
      const room = cap - written;
      if (chunk.length <= room) { dst.write(chunk); written += chunk.length; return; }
      dst.write(chunk.subarray(0, room));
      dst.write(`\n[nightguard: output truncated at ${cap} bytes]\n`);
      truncated = true;
    });
    src.on('end', () => dst.end(resolve));
    src.on('error', () => dst.end(resolve));
  });
}

/** F54/F55/F78 — execa, shell:false, timeout with SIGTERM then SIGKILL after 10s, output to capped files. */
export class ExecaCommandRunner implements CommandRunner {
  constructor(private readonly capBytes = OUTPUT_CAP_BYTES, private readonly forceKillAfterMs = 10_000) {}

  async run(spec: CommandSpec, signal?: AbortSignal): Promise<CommandResult> {
    for (const a of spec.argv) if (a.includes('\0')) throw new NightGuardException(ngError('CONFIG_INVALID', 'config', 'NUL in argv', { component: 'verification/CommandRunner', operation: 'run' }));
    await fs.mkdir(spec.logDir, { recursive: true });
    const stdoutPath = path.join(spec.logDir, `${spec.id}.stdout.log`);
    const stderrPath = path.join(spec.logDir, `${spec.id}.stderr.log`);
    const out = createWriteStream(stdoutPath), errS = createWriteStream(stderrPath);
    const start = Date.now();
    const child = execa(spec.argv[0]!, spec.argv.slice(1), {
      cwd: spec.cwd, shell: false, timeout: spec.timeoutSec * 1000, killSignal: 'SIGTERM',
      forceKillAfterDelay: this.forceKillAfterMs, env: { ...minimalEnv(spec.env), ...(spec.secretEnv ?? {}) }, extendEnv: false,
      reject: false, buffer: false, stdin: 'ignore', cancelSignal: signal, windowsHide: true,
    });
    const pipes = Promise.all([pipeCapped(child.stdout, out, this.capBytes), pipeCapped(child.stderr, errS, this.capBytes)]);
    const r = await child;
    await pipes;
    const failedToSpawn = r.exitCode === undefined && !r.timedOut && !r.signal;
    if (failedToSpawn) await fs.appendFile(stderrPath, `[nightguard] ${r.message ?? 'spawn failed'}\n`);
    return {
      command: spec.argv.join(' '), cwd: spec.cwd,
      exitCode: r.exitCode ?? null, signal: r.signal ?? undefined,
      durationMs: Date.now() - start, stdoutPath, stderrPath, timedOut: !!r.timedOut,
    };
  }
}
