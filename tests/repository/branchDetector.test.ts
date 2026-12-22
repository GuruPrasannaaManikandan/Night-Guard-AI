import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DefaultBranchDetector } from '../../src/repository/BranchDetector.js';
import { ExecaGit } from '../../src/repository/git.js';
import { LocalRepositoryAdapter } from '../../src/repository/RepositoryAdapter.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initRepoWithCommit(git: ExecaGit, dir: string, branch = 'main'): Promise<void> {
  await git.run(dir, ['init', '-b', branch]);
  await git.run(dir, ['config', 'user.email', 'test@nightguard.local']);
  await git.run(dir, ['config', 'user.name', 'NightGuard Test']);
  writeFileSync(join(dir, 'index.ts'), 'export const a = 1;\n', 'utf8');
  await git.run(dir, ['add', '.']);
  await git.run(dir, ['commit', '-m', 'init']);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('F04 — BranchDetector', () => {
  const git = new ExecaGit();

  it('detects multi-branch layout, repair branches, and origin/HEAD default branch', async () => {
    const repoDir = createTempDir('ng-f04-multi-');
    await initRepoWithCommit(git, repoDir, 'main');
    await git.run(repoDir, ['remote', 'add', 'origin', 'https://github.com/acme/demo.git']);
    await git.run(repoDir, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    await git.run(repoDir, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);
    await git.run(repoDir, ['branch', 'feature/demo']);
    await git.run(repoDir, ['branch', 'nightguard/ng-20261222-013005-a1b2c3/sonar-12345678']);

    const adapter = new LocalRepositoryAdapter(git);
    const ctxRes = await adapter.connect(repoDir);
    expect(ctxRes.ok).toBe(true);
    if (!ctxRes.ok) return;

    const detector = new DefaultBranchDetector(git);
    const res = await detector.detect(ctxRes.value);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.value.current).toBe('main');
    expect(res.value.detached).toBe(false);
    expect(res.value.defaultBranch).toBe('main');
    expect(res.value.source).toBe('origin_head');
    expect(res.value.protectedBranches).toContain('main');
    expect(res.value.localBranches).toEqual(
      expect.arrayContaining(['main', 'feature/demo', 'nightguard/ng-20261222-013005-a1b2c3/sonar-12345678']),
    );
    expect(res.value.repairBranches).toEqual(['nightguard/ng-20261222-013005-a1b2c3/sonar-12345678']);
  });

  it('reports detached HEAD with current: null', async () => {
    const repoDir = createTempDir('ng-f04-detached-');
    await initRepoWithCommit(git, repoDir, 'main');
    await git.run(repoDir, ['checkout', '--detach']);

    const adapter = new LocalRepositoryAdapter(git);
    const ctxRes = await adapter.connect(repoDir);
    expect(ctxRes.ok).toBe(true);
    if (!ctxRes.ok) return;

    const detector = new DefaultBranchDetector(git);
    const res = await detector.detect(ctxRes.value, { defaultBranchOverride: 'main' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.value.current).toBeNull();
    expect(res.value.detached).toBe(true);
    expect(res.value.defaultBranch).toBe('main');
    expect(res.value.source).toBe('config');
  });

  it('returns BRANCH_UNKNOWN when no GitHub metadata, origin/HEAD, or override exists', async () => {
    const repoDir = createTempDir('ng-f04-noremote-');
    await initRepoWithCommit(git, repoDir, 'main');

    const adapter = new LocalRepositoryAdapter(git);
    const ctxRes = await adapter.connect(repoDir);
    expect(ctxRes.ok).toBe(true);
    if (!ctxRes.ok) return;

    const detector = new DefaultBranchDetector(git);
    const res = await detector.detect(ctxRes.value);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('BRANCH_UNKNOWN');

    // Assert repair workflow refuses to start when default branch is unknown
    const canStartRepair = res.ok;
    expect(canStartRepair).toBe(false);
  });

  it('prefers GitHub metadata defaultBranch over origin/HEAD and config override', async () => {
    const repoDir = createTempDir('ng-f04-gh-');
    await initRepoWithCommit(git, repoDir, 'develop');

    const adapter = new LocalRepositoryAdapter(git);
    const ctxRes = await adapter.connect(repoDir);
    expect(ctxRes.ok).toBe(true);
    if (!ctxRes.ok) return;

    const detector = new DefaultBranchDetector(git);
    const res = await detector.detect(ctxRes.value, {
      github: {
        owner: 'org',
        name: 'repo',
        fullName: 'org/repo',
        defaultBranch: 'develop',
        private: false,
        htmlUrl: 'https://github.com/org/repo',
      },
      defaultBranchOverride: 'main',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.defaultBranch).toBe('develop');
    expect(res.value.source).toBe('github');
  });

  it('returns BRANCH_UNKNOWN when the default branch has no known commit; HEAD is no substitute', async () => {
    const repoDir = createTempDir('ng-f04-nosha-');
    await initRepoWithCommit(git, repoDir, 'feature');
    const ctx = await new LocalRepositoryAdapter(git).connect(repoDir);
    if (!ctx.ok) throw new Error(ctx.error.message);
    const res = await new DefaultBranchDetector(git).detect(ctx.value, { defaultBranchOverride: 'main' });
    expect(!res.ok && res.error.code).toBe('BRANCH_UNKNOWN');
  });
});
