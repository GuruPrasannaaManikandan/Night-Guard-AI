import { execa } from 'execa';
import type { CommandResult } from '../contracts/index.js';

export interface GitRunOptions {
  timeoutSec?: number;
}

export interface GitCommandResult extends CommandResult {
  stdout: string;
  stderr: string;
}

export interface Git {
  run(cwd: string, args: string[], opts?: GitRunOptions): Promise<GitCommandResult>;
  version(): Promise<string | null>;
  revParse(cwd: string, args: string[]): Promise<GitCommandResult>;
  statusPorcelain(cwd: string): Promise<GitCommandResult>;
  currentBranch(cwd: string): Promise<string | null>;
  listBranches(cwd: string): Promise<string[]>;
  listRemotes(cwd: string): Promise<{ name: string; url: string }[]>;
  symbolicRef(cwd: string, ref: string): Promise<string | null>;
  worktreeAdd(
    cwd: string,
    worktreePath: string,
    branch: string,
    startPoint: string,
  ): Promise<GitCommandResult>;
  worktreeRemove(cwd: string, worktreePath: string, force?: boolean): Promise<GitCommandResult>;
  resetHard(cwd: string, sha: string): Promise<GitCommandResult>;
  cleanFdx(cwd: string): Promise<GitCommandResult>;
  commit(cwd: string, message: string): Promise<GitCommandResult>;
  push(cwd: string, remote: string, branch: string): Promise<GitCommandResult>;
  diffNameStatus(cwd: string, baseRef?: string): Promise<GitCommandResult>;
  diffPatch(cwd: string, baseRef?: string): Promise<GitCommandResult>;
  revListCount(cwd: string, range: string): Promise<number>;
}

const DEFAULT_GIT_TIMEOUT_MS = 60_000;

export class ExecaGit implements Git {
  async run(cwd: string, args: string[], opts?: GitRunOptions): Promise<GitCommandResult> {
    const start = Date.now();
    const timeoutMs = (opts?.timeoutSec ?? 60) * 1000 || DEFAULT_GIT_TIMEOUT_MS;

    const result = await execa('git', args, {
      cwd,
      shell: false,
      reject: false,
      timeout: timeoutMs,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never', // no sign-in window of Git Credential Manager at night
      },
    });

    const durationMs = Date.now() - start;
    const stdout = typeof result.stdout === 'string' ? result.stdout : '';
    const stderr = typeof result.stderr === 'string' ? result.stderr : '';

    return {
      command: `git ${args.join(' ')}`,
      cwd,
      exitCode: result.exitCode ?? null,
      signal: result.signal ?? undefined,
      durationMs,
      stdoutPath: '',
      stderrPath: '',
      timedOut: Boolean(result.timedOut),
      stdout,
      stderr,
    };
  }

  async version(): Promise<string | null> {
    try {
      const res = await this.run(process.cwd(), ['--version'], { timeoutSec: 10 });
      if (res.exitCode !== 0) return null;
      const match = res.stdout.match(/git version\s+([\d.]+)/i);
      return match?.[1] ?? res.stdout.trim();
    } catch {
      return null;
    }
  }

  async revParse(cwd: string, args: string[]): Promise<GitCommandResult> {
    return this.run(cwd, ['rev-parse', ...args]);
  }

  async statusPorcelain(cwd: string): Promise<GitCommandResult> {
    return this.run(cwd, ['status', '--porcelain=v1']);
  }

  async currentBranch(cwd: string): Promise<string | null> {
    const res = await this.run(cwd, ['branch', '--show-current']);
    if (res.exitCode !== 0) return null;
    const name = res.stdout.trim();
    return name.length > 0 ? name : null;
  }

  async listBranches(cwd: string): Promise<string[]> {
    const res = await this.run(cwd, ['branch', '--list', '--format=%(refname:short)']);
    if (res.exitCode !== 0) return [];
    return res.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }

  async listRemotes(cwd: string): Promise<{ name: string; url: string }[]> {
    const res = await this.run(cwd, ['remote', '-v']);
    if (res.exitCode !== 0) return [];
    const seen = new Map<string, string>();
    for (const line of res.stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const match = trimmed.match(/^(\S+)\s+(\S+)\s+\((fetch|push)\)$/);
      if (match && match[1] && match[2]) {
        if (!seen.has(match[1]) || match[3] === 'fetch') {
          seen.set(match[1], match[2]);
        }
      }
    }
    return Array.from(seen.entries()).map(([name, url]) => ({ name, url }));
  }

  async symbolicRef(cwd: string, ref: string): Promise<string | null> {
    const res = await this.run(cwd, ['symbolic-ref', ref]);
    if (res.exitCode !== 0) return null;
    const out = res.stdout.trim();
    return out.length > 0 ? out : null;
  }

  async worktreeAdd(
    cwd: string,
    worktreePath: string,
    branch: string,
    startPoint: string,
  ): Promise<GitCommandResult> {
    return this.run(cwd, ['worktree', 'add', '-b', branch, worktreePath, startPoint]);
  }

  async worktreeRemove(cwd: string, worktreePath: string, force = false): Promise<GitCommandResult> {
    const args = force
      ? ['worktree', 'remove', '--force', worktreePath]
      : ['worktree', 'remove', worktreePath];
    return this.run(cwd, args);
  }

  async resetHard(cwd: string, sha: string): Promise<GitCommandResult> {
    return this.run(cwd, ['reset', '--hard', sha]);
  }

  async cleanFdx(cwd: string): Promise<GitCommandResult> {
    return this.run(cwd, ['clean', '-fdx']);
  }

  async commit(cwd: string, message: string): Promise<GitCommandResult> {
    return this.run(cwd, ['commit', '-m', message]);
  }

  async push(cwd: string, remote: string, branch: string): Promise<GitCommandResult> {
    if (!branch.startsWith('nightguard/')) {
      throw new Error(`Safety violation: NightGuard refuses to push to non-repair branch "${branch}".`);
    }
    // Never force-push
    return this.run(cwd, ['push', remote, branch]);
  }

  async diffNameStatus(cwd: string, baseRef?: string): Promise<GitCommandResult> {
    const args = baseRef ? ['diff', '--name-status', baseRef] : ['diff', '--name-status'];
    return this.run(cwd, args);
  }

  async diffPatch(cwd: string, baseRef?: string): Promise<GitCommandResult> {
    const args = baseRef ? ['diff', baseRef] : ['diff'];
    return this.run(cwd, args);
  }

  async revListCount(cwd: string, range: string): Promise<number> {
    const res = await this.run(cwd, ['rev-list', '--count', range]);
    if (res.exitCode !== 0) return 0;
    const n = Number.parseInt(res.stdout.trim(), 10);
    return Number.isNaN(n) ? 0 : n;
  }
}

export const defaultGit: Git = new ExecaGit();
