import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { BuildResult } from '../contracts/verification.js';
import { parseCommand, type CommandRunner } from './CommandRunner.js';

export interface CheckContext {
  cwd: string;
  revision: string;
  logDir: string;
  executionId: string;
  timeoutSec: number;
}

/**
 * The command that installs what the lockfile in `dir` names, or undefined when there is nothing to install.
 * None of them changes a tracked file, so the revision that is being verified stays the same.
 */
export function detectInstallCommand(dir: string): string[] | undefined {
  const has = (file: string) => existsSync(path.join(dir, file));
  if (!has('package.json')) return undefined;
  if (has('pnpm-lock.yaml')) return ['pnpm', 'install', '--frozen-lockfile', '--prefer-offline'];
  if (has('yarn.lock')) return ['yarn', 'install', has('.yarnrc.yml') ? '--immutable' : '--frozen-lockfile'];
  const quiet = ['--prefer-offline', '--no-audit', '--no-fund'];
  if (has('package-lock.json') || has('npm-shrinkwrap.json')) return ['npm', 'ci', ...quiet];
  let pkg: { dependencies?: object; devDependencies?: object };
  try {
    pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as typeof pkg;
  } catch {
    return undefined; // the build reports a broken manifest better than an install would
  }
  const declared = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).length;
  return declared ? ['npm', 'install', '--no-package-lock', ...quiet] : undefined;
}

/** F54 */
export class BuildVerifier {
  constructor(private readonly runner: CommandRunner) {}

  /**
   * A worktree is a fresh checkout without `node_modules`, so the build and test commands cannot work until
   * the dependencies are installed. `command`: `verification.installCommand`; undefined detects it, ''
   * turns this off. Returns the failure, or undefined when the checkout is ready.
   */
  async install(
    command: string | undefined,
    ctx: CheckContext,
    signal?: AbortSignal,
  ): Promise<BuildResult | undefined> {
    const argv =
      command === undefined
        ? detectInstallCommand(ctx.cwd)
        : command.trim()
          ? parseCommand(command)
          : undefined;
    if (!argv) return undefined;
    const r = await this.runner.run(
      { id: 'install', argv, cwd: ctx.cwd, timeoutSec: ctx.timeoutSec, logDir: ctx.logDir },
      signal,
    );
    if (r.exitCode === 0) return undefined;
    const why = r.timedOut
      ? `exceeded ${ctx.timeoutSec}s`
      : `exited with ${r.exitCode ?? r.signal ?? 'an error'}`;
    return {
      status: r.timedOut ? 'timed_out' : 'failed',
      reason: `dependencies could not be installed: ${r.command} ${why}`,
      command: r,
      revision: ctx.revision,
    };
  }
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
