import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { RunState } from '../../src/contracts/persistence.js';
import { FileIdempotencyLedger } from '../../src/persistence/IdempotencyLedger.js';
import { PrService, type GitHubPort } from '../../src/verification/PrService.js';
import { execaGit } from '../../src/workspace/git.js';
import { WorkspaceManager } from '../../src/workspace/WorkspaceManager.js';
import { passingEvidence, RUN, task, tmpDir } from '../helpers/fixtures.js';

function repo() {
  const dir = tmpDir('ng-target-');
  const g = (...a: string[]) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  execFileSync('node', ['-e', `require('fs').writeFileSync('a.ts','let x = 1;\\n')`], { cwd: dir });
  g('add', '.'); g('commit', '-qm', 'init');
  return { dir, g, sha: g('rev-parse', 'HEAD') };
}

describe('WorkspaceManager (F61)', () => {
  it('creates an isolated worktree; main checkout and default branch untouched', async () => {
    const { dir, sha } = repo();
    const wm = new WorkspaceManager({ targetRepo: dir, worktreesDir: tmpDir('ng-wt-'), defaultBranch: 'main', git: execaGit, ledger: new FileIdempotencyLedger(path.join(tmpDir(), 'l.json')) });
    const t = task('running');
    const before = await wm.snapshot();
    const r = await wm.create(t, sha);
    if (!r.ok) throw new Error(r.error.message);
    expect(r.value.branch).toMatch(/^nightguard\/ng-.*\/sonar-[0-9a-f]{8}$/);
    expect((await wm.create(t, sha)).ok).toBe(true); // idempotent
    await fs.writeFile(path.join(r.value.path, 'a.ts'), 'const x = 1;\n');
    const iso = await wm.verifyIsolation(r.value, before, ['a.ts']);
    expect(iso).toMatchObject({ verified: true, outOfScopeFiles: [], defaultBranchShaBefore: sha, defaultBranchShaAfter: sha });
    const rev1 = await wm.worktreeRevision(r.value);
    expect(rev1.startsWith(`${sha}+`)).toBe(true);
    await fs.writeFile(path.join(r.value.path, 'evil.ts'), 'x');
    const iso2 = await wm.verifyIsolation(r.value, before, ['a.ts']);
    expect(iso2.verified).toBe(false);
    expect(iso2.outOfScopeFiles).toEqual(['evil.ts']);
    await expect(wm.commit(r.value, t, 'm')).rejects.toThrow(/ILLEGAL_STATE/);
    await wm.reset(r.value);
    expect(await wm.changedFiles(r.value)).toEqual([]);
    const sha2 = await wm.commit((await fs.writeFile(path.join(r.value.path, 'a.ts'), 'const y=2;\n'), r.value), { ...t, state: 'accepted' }, 'fix(nightguard): x');
    expect(sha2).not.toBe(sha);
    expect((await wm.snapshot()).defaultSha).toBe(sha);
  }, 60_000);

  it('fails with ISOLATION_FAILED when the worktree dir already exists', async () => {
    const { dir, sha } = repo();
    const wtDir = tmpDir('ng-wt-');
    const t = task('running');
    await fs.mkdir(path.join(wtDir, `sonar-${t.taskId.slice(2, 10)}`));
    const wm = new WorkspaceManager({ targetRepo: dir, worktreesDir: wtDir, defaultBranch: 'main', git: execaGit, ledger: new FileIdempotencyLedger(path.join(tmpDir(), 'l.json')) });
    const r = await wm.create(t, sha);
    expect(!r.ok && r.error.code).toBe('ISOLATION_FAILED');
  }, 30_000);
});

describe('PrService (F62, F71)', () => {
  const ws = { path: '/w', branch: `nightguard/${RUN}/sonar-1`, baseSha: 'a', createdAt: 'z' };
  const state = (decision: 'accepted' | 'rejected'): RunState => ({ verifications: { 'x-1': { taskId: 't', executionId: 'x-1', revision: 'r1', decision, reasons: [], evidence: passingEvidence(), decidedAt: 'z' } } } as unknown as RunState);
  const gh = (existing: boolean) => {
    const created: string[] = [];
    const port: GitHubPort = {
      findPullRequestByHead: async (b) => (existing ? { number: 5, title: '', head: b, base: 'main', author: 'a', state: 'open', draft: true, headSha: 's', updatedAt: 'z' } : null),
      createPullRequest: async (p) => { created.push(p.body); return { ok: true, value: { number: 6, url: 'https://gh/6', createdAt: 'z' } }; },
    };
    return { port, created };
  };
  const svc = (g: GitHubPort) => new PrService(g, new FileIdempotencyLedger(path.join(tmpDir(), 'l.json')), { defaultBranch: 'main', titleFor: () => 'NightGuard: fix' });

  it('guards on accepted state + persisted accepted result', async () => {
    const t = task('verifying', { workspace: ws, lastExecutionId: 'x-1' });
    expect((await svc(gh(false).port).createForAcceptedTask(t, state('accepted'))).ok).toBe(false);
    const r = await svc(gh(false).port).createForAcceptedTask({ ...t, state: 'accepted' }, state('rejected'));
    expect(!r.ok && r.error.code).toBe('ILLEGAL_STATE');
  });
  it('creates once with verification table + marker, then reuses via ledger', async () => {
    const t = task('accepted', { workspace: ws, lastExecutionId: 'x-1' });
    const { port, created } = gh(false);
    const s = svc(port);
    const a = await s.createForAcceptedTask(t, state('accepted'));
    const b = await s.createForAcceptedTask(t, state('accepted'));
    expect(a.ok && a.value).toMatchObject({ number: 6, reused: false, draft: true });
    expect(b.ok && b.value).toMatchObject({ number: 6, reused: true });
    expect(created).toHaveLength(1);
    expect(created[0]).toContain(`<!-- nightguard:task=${t.taskId}`);
    expect(created[0]).toContain('| Quality gate | passed |');
  });
  it('reuses an existing PR found on GitHub', async () => {
    const t = task('accepted', { workspace: ws, lastExecutionId: 'x-1' });
    const { port, created } = gh(true);
    const r = await svc(port).createForAcceptedTask(t, state('accepted'));
    expect(r.ok && r.value).toMatchObject({ number: 5, reused: true });
    expect(created).toHaveLength(0);
  });
});
