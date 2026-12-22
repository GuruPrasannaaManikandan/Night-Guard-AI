/** TEST-ONLY: a temporary target repository, with NightGuard-style worktrees. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Workspace } from '../../src/contracts/workspace.js';

export const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export function targetRepo(files: Record<string, string>) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'ng-target-')));
  const root = join(base, 'repo');
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), text);
  }
  git(root, 'init', '-q', '-b', 'main');
  for (const [k, v] of [
    ['user.email', 'test@example.test'],
    ['user.name', 'test'],
    ['core.autocrlf', 'false'],
    ['commit.gpgsign', 'false'],
  ] as const)
    git(root, 'config', k, v);
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'initial');
  const baseSha = git(root, 'rev-parse', 'HEAD');
  return {
    root,
    base,
    baseSha,
    worktree(name: string): Workspace {
      const path = join(base, 'worktrees', name);
      const branch = `nightguard/test/${name}`;
      git(root, 'worktree', 'add', '-q', '-b', branch, path, baseSha);
      return { path, branch, baseSha, createdAt: new Date().toISOString() };
    },
  };
}
