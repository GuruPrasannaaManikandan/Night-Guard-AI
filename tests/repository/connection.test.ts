import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExecaGit } from '../../src/repository/git.js';
import { LocalRepositoryAdapter } from '../../src/repository/RepositoryAdapter.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('F01 — RepositoryAdapter.connect', () => {
  const git = new ExecaGit();

  it('connects to a valid Git repository without modifying files or git status', async () => {
    const repoDir = createTempDir('ng-f01-valid-');
    const readmePath = join(repoDir, 'README.md');
    writeFileSync(readmePath, '# Sample Repo\n', 'utf8');

    await git.run(repoDir, ['init', '-b', 'main']);
    await git.run(repoDir, ['config', 'user.email', 'test@nightguard.local']);
    await git.run(repoDir, ['config', 'user.name', 'NightGuard Test']);
    await git.run(repoDir, ['add', '.']);
    await git.run(repoDir, ['commit', '-m', 'initial commit']);

    const statusBefore = (await git.statusPorcelain(repoDir)).stdout;
    const mtimeBefore = statSync(readmePath).mtimeMs;

    const adapter = new LocalRepositoryAdapter(git);
    const res = await adapter.connect(repoDir);

    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const topLevel = resolve((await git.revParse(repoDir, ['--show-toplevel'])).stdout.trim());
    expect(res.value.rootPath).toBe(topLevel);
    expect(res.value.repositoryId).toMatch(/^[a-f0-9]{12}$/);
    expect(res.value.connectedAt).toMatch(/Z$/);
    expect(adapter.getContext()).toEqual(res.value);

    const statusAfter = (await git.statusPorcelain(repoDir)).stdout;
    const mtimeAfter = statSync(readmePath).mtimeMs;
    expect(statusAfter).toBe(statusBefore);
    expect(mtimeAfter).toBe(mtimeBefore);
  });

  it('returns REPO_NOT_FOUND for a non-existent path', async () => {
    const missing = join(tmpdir(), `ng-f01-missing-${Date.now()}`);
    const adapter = new LocalRepositoryAdapter(git);
    const res = await adapter.connect(missing);

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('REPO_NOT_FOUND');
    expect(res.error.message).toContain(missing);
  });

  it('returns REPO_NOT_GIT for a plain directory without modifying it', async () => {
    const plainDir = createTempDir('ng-f01-plain-');
    const subDir = join(plainDir, 'notes');
    mkdirSync(subDir);
    const file = join(subDir, 'a.txt');
    writeFileSync(file, 'hello', 'utf8');
    const mtimeBefore = statSync(file).mtimeMs;

    // The home directory, and so the temporary one on Windows, may itself be in a repository.
    vi.stubEnv('GIT_CEILING_DIRECTORIES', dirname(plainDir));
    const adapter = new LocalRepositoryAdapter(git);
    const res = await adapter.connect(plainDir);

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('REPO_NOT_GIT');
    expect(statSync(file).mtimeMs).toBe(mtimeBefore);
  });
});
