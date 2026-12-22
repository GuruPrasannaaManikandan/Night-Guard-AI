/**
 * F47, F51–F53: the only place that knows Tirion's command line, result file and exit codes (doc 02 §3).
 * Checked against Tirion 0.6.0.998 (docs/evidence/spikes/tirion-cli.md):
 *   - no `--allow-network`: without it network requests are refused, while `--allow-network=deny` would
 *     approve a host named "deny";
 *   - `--result-file` is absolute: a relative path is resolved against `--cd`, i.e. inside the worktree;
 *   - exit 143 means `--timeout` or SIGTERM, so callers must look at the supervisor status first.
 */
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import type { NightGuardError, Result } from '../../contracts/common.js';
import type { ErrorCode } from '../../contracts/errors.js';
import type { TirionResult } from '../../contracts/repair.js';
import type { TaskState } from '../../contracts/tasks.js';
import { NightGuardFailure, fail, makeError, ok } from '../../core/errors.js';
import type { RedactorPort, TirionAdapter, TirionInvocation } from './types.js';

const C = 'integrations/tirion';
const STDERR_LINES = 200;

export interface TirionOptions {
  binary?: string;
  permissionMode?: 'fail-on-ask' | 'allow-and-record';
  maxModelRequests?: number;
  extraArgs?: readonly string[];
  runsDir: string;
  redactor: RedactorPort;
  /** For tests: arguments placed before Tirion's own (e.g. a script run by node). */
  prefixArgs?: readonly string[];
}

/** Options NightGuard sets itself, or that would weaken the sandbox; `tirion.extraArgs` may not use them. */
const RESERVED = [
  '--prompt',
  '-p',
  '--prompt-json',
  '--cd',
  '-C',
  '--mode',
  '--prompt-permission-mode',
  '--format',
  '--result-file',
  '--timeout',
  '--max-model-requests',
  '--no-subagents',
  '--allow-network',
  '--allow-tool',
  '--access',
  '--access-profile',
  '--shell-sandbox',
  '--hooks-config',
  '--mcp-config',
  '--resume',
  '--continue',
];

const ResultFile = z.looseObject({
  outcome: z.looseObject({ status: z.string() }).optional(),
  exit_classification: z.string().optional(),
  session_id: z.string().optional(),
  final_text: z.string().nullish(),
  usage: z.record(z.string(), z.unknown()).optional(),
  error: z.string().nullish(),
});
const CLASSES = [
  'success',
  'incomplete',
  'failure',
  'permission_fail',
  'structured_output_invalid',
  'budget_cap',
  'connection_lost',
  'cancelled',
] as const;
const OUTCOMES = ['completed', 'incomplete', 'failed', 'cancelled'] as const;

export class CliTirionAdapter implements TirionAdapter {
  private readonly binary: string;
  constructor(private readonly o: TirionOptions) {
    this.binary = o.binary ?? 'tirion';
    const mode: string = o.permissionMode ?? 'fail-on-ask';
    if (mode !== 'fail-on-ask' && mode !== 'allow-and-record') {
      throw new NightGuardFailure(
        makeError('CONFIG_INVALID', `tirion.permissionMode ${mode} is not allowed`, C, 'configure'),
      );
    }
    const bad = o.extraArgs?.find((a) => RESERVED.includes(a.split('=')[0] as string) || /^-[pC]./.test(a));
    if (bad) {
      throw new NightGuardFailure(
        makeError('CONFIG_INVALID', `tirion.extraArgs may not contain ${bad.split('=')[0]}`, C, 'configure'),
      );
    }
  }

  async preflight(): Promise<Result<{ version: string; authConfigured: boolean }>> {
    const v = await this.exec(['--version']);
    if (v.missing)
      return fail(makeError('TIRION_NOT_INSTALLED', `${this.binary} was not found`, C, 'preflight'));
    if (v.code !== 0) return fail(makeError('TIRION_FAILED', 'tirion --version failed', C, 'preflight'));
    const auth = await this.exec(['auth', 'status', '--json']);
    return ok({
      version: v.stdout.trim().replace(/^tirion\s+/, ''),
      authConfigured: authConfigured(auth.stdout),
    });
  }

  buildArgs(inv: TirionInvocation): { command: string; args: string[]; stdin: string; resultFile: string } {
    const resultFile = this.file(inv, 'result.json');
    return {
      command: this.binary,
      args: [
        ...(this.o.prefixArgs ?? []),
        '--prompt',
        '-', // the prompt arrives on stdin
        '--cd',
        inv.workspace.path,
        '--mode',
        'build',
        '--prompt-permission-mode',
        this.o.permissionMode ?? 'fail-on-ask',
        '--format',
        'result-json',
        '--result-file',
        resultFile,
        '--timeout',
        String(Math.max(1, Math.ceil(inv.timeoutSec))),
        '--max-model-requests',
        String(this.o.maxModelRequests ?? 60),
        '--no-subagents',
        ...(this.o.extraArgs ?? []),
      ],
      stdin: inv.prompt.text,
      resultFile,
    };
  }

  /** runs/<runId>/tirion/<executionId>.<suffix>, absolute. */
  file(inv: Pick<TirionInvocation, 'runId' | 'executionId'>, suffix: string): string {
    return resolve(join(this.o.runsDir, inv.runId, 'tirion', `${inv.executionId}.${suffix}`));
  }

  /** F52: nothing is synthesised. A missing file is `unavailable`, an unreadable one `malformed`. */
  parseResult(resultFile: string, exitCode: number | null, stderr: string): TirionResult {
    const out: TirionResult = { exitCode, outputStatus: 'unavailable' };
    const tail = this.o.redactor.redact(stderr.split(/\r?\n/).slice(-STDERR_LINES).join('\n')).trim();
    if (tail) {
      const path = resultFile.replace(/(\.result)?\.json$/, '') + '.stderr.log';
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `${tail}\n`);
      out.stderrTailPath = path;
    }
    let text: string;
    try {
      text = readFileSync(resultFile, 'utf8');
    } catch {
      return out;
    }
    out.resultFilePath = resultFile;
    let parsed: z.infer<typeof ResultFile>;
    try {
      parsed = ResultFile.parse(JSON.parse(text));
    } catch {
      return { ...out, outputStatus: 'malformed' };
    }
    // Stored evidence must not hold secrets either (matrix §16 rule 2).
    const clean = this.o.redactor.redact(text);
    if (clean !== text) writeFileSync(resultFile, clean);
    const cls = CLASSES.find((c) => c === parsed.exit_classification);
    const outcome = OUTCOMES.find((s) => s === parsed.outcome?.status);
    return {
      ...out,
      outputStatus: 'available',
      ...(cls ? { exitClassification: cls } : {}),
      ...(outcome ? { outcomeStatus: outcome } : {}),
      ...(parsed.session_id ? { sessionId: parsed.session_id } : {}),
      ...(parsed.final_text ? { finalText: this.o.redactor.redact(parsed.final_text) } : {}),
      ...(parsed.usage ? { usage: parsed.usage } : {}),
    };
  }

  /** F53, doc 02 §3.3. Never returns `accepted`: a clean exit only earns verification. */
  mapExit(r: TirionResult): { error?: NightGuardError; nextState: TaskState } {
    const to = (code: ErrorCode, message: string, nextState: TaskState) => ({
      error: makeError(code, message, C, 'run', {
        details: {
          exitCode: r.exitCode,
          ...(r.exitClassification ? { classification: r.exitClassification } : {}),
          ...(r.stderrTailPath ? { stderrTail: r.stderrTailPath } : {}),
        },
      }),
      nextState,
    });
    const stderr = r.stderrTailPath ? readOr(r.stderrTailPath, '') : '';
    switch (r.exitCode) {
      case 2:
        return to('TIRION_BAD_INVOCATION', 'Tirion rejected its command line', 'failed');
      case 3:
        return to('TIRION_UNKNOWN_SESSION', 'Tirion does not know the session', 'failed');
      case 75:
        return to('TIRION_CONNECTION_LOST', 'Tirion lost its model provider', 'retry_pending');
      case 130:
        return to('TIRION_INTERRUPTED', 'Tirion was interrupted', 'interrupted');
      case 143:
        return to('TIRION_TIMEOUT', 'Tirion reached its time limit', 'retry_pending');
    }
    // Omega's supervisor reports a failed spawn as exit code 1 with this message.
    if (r.outputStatus === 'unavailable' && /^spawn .*ENOENT/m.test(stderr)) {
      return to('TIRION_NOT_INSTALLED', `${this.binary} was not found`, 'failed');
    }
    if (/no provider is configured/i.test(stderr)) {
      return to('TIRION_AUTH_MISSING', 'Tirion has no model provider; run `tirion auth login`', 'failed');
    }
    if (r.exitClassification === 'permission_fail') {
      return to(
        'TIRION_PERMISSION_DENIED',
        'Tirion asked for a permission nobody can give',
        'awaiting_human_review',
      );
    }
    if (r.outputStatus !== 'available') {
      return to('TIRION_OUTPUT_MALFORMED', `Tirion's result file is ${r.outputStatus}`, 'retry_pending');
    }
    if (r.exitCode === 0 && r.outcomeStatus === 'completed') return { nextState: 'verifying' };
    const what = r.exitClassification ?? r.outcomeStatus ?? 'failure';
    return to('TIRION_FAILED', `Tirion stopped with exit ${r.exitCode ?? 'none'} (${what})`, 'retry_pending');
  }

  private exec(args: string[]): Promise<{ code: number; stdout: string; missing: boolean }> {
    return new Promise((done) => {
      execFile(
        this.binary,
        [...(this.o.prefixArgs ?? []), ...args],
        { timeout: 30_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
        (err, stdout) => {
          const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
          done({ code, stdout, missing: (err as NodeJS.ErrnoException | null)?.code === 'ENOENT' });
        },
      );
    });
  }
}

const readOr = (path: string, fallback: string): string => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return fallback;
  }
};

/** `tirion auth status --json` lists every known provider; one that is set up has another status. */
export function authConfigured(json: string): boolean {
  try {
    const statuses =
      (JSON.parse(json) as { data?: { statuses?: { status?: string }[] } }).data?.statuses ?? [];
    return statuses.some((s) => s.status !== undefined && !['not_configured', 'disabled'].includes(s.status));
  } catch {
    return false;
  }
}
