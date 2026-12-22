import type { BuildResult } from '../contracts/verification.js';
import { parseCommand, type CommandRunner } from './CommandRunner.js';

export interface CheckContext {
  cwd: string;
  revision: string;
  logDir: string;
  executionId: string;
  timeoutSec: number;
}

/** F54 */
export class BuildVerifier {
  constructor(private readonly runner: CommandRunner) {}
  async verify(command: string | undefined, ctx: CheckContext, signal?: AbortSignal): Promise<BuildResult> {
    if (!command)
      return { status: 'skipped', reason: 'no build command configured or detected', revision: ctx.revision };
    const r = await this.runner.run(
      {
        id: 'build',
        argv: parseCommand(command),
        cwd: ctx.cwd,
        timeoutSec: ctx.timeoutSec,
        logDir: ctx.logDir,
      },
      signal,
    );
    if (r.timedOut)
      return {
        status: 'timed_out',
        reason: `build exceeded ${ctx.timeoutSec}s`,
        command: r,
        revision: ctx.revision,
      };
    return r.exitCode === 0
      ? { status: 'passed', command: r, revision: ctx.revision }
      : {
          status: 'failed',
          reason: `build exited with ${r.exitCode ?? r.signal}`,
          command: r,
          revision: ctx.revision,
        };
  }
}
