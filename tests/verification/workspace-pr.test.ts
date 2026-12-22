import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { RepairPlan } from '../../src/contracts/maintenance.js';
import type { RepairExecution } from '../../src/contracts/repair.js';
import type { BranchInfo } from '../../src/contracts/repository.js';
import type { CommandResult, VerificationResult } from '../../src/contracts/verification.js';
import { FileIdempotencyLedger } from '../../src/persistence/IdempotencyLedger.js';
import { DefaultAcceptancePolicy } from '../../src/verification/AcceptancePolicy.js';
import { verificationArtifactPath } from '../../src/verification/artifacts.js';
import { BuildVerifier } from '../../src/verification/BuildVerifier.js';
import type { CommandRunner } from '../../src/verification/CommandRunner.js';
import { PrService, type GitHubPort } from '../../src/verification/PrService.js';
import { RegressionVerifier } from '../../src/verification/RegressionVerifier.js';
import { TestVerifier } from '../../src/verification/TestVerifier.js';
import { VerificationPipeline } from '../../src/verification/VerificationPipeline.js';

import { WorkspaceManager } from '../../src/workspace/WorkspaceManager.js';
import { RUN_ID, task } from '../fakes/fixtures.js';
import { eventTypes, fileHarness, passingEvidence, testGit, tmpDir } from '../helpers/deeraj.js';

function repo() {
  const dir = tmpDir('ng-target-');
  const g = (...a: string[]) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  execFileSync(process.execPath, ['-e', "require('fs').writeFileSync('a.ts','let x = 1;\\n')"], { cwd: dir });
  g('add', '.');
  g('commit', '-qm', 'init');
  return { dir, sha: g('rev-parse', 'HEAD') };
}
const branchInfo = (sha: string): BranchInfo => ({
  current: 'main',
  detached: false,
  headSha: sha,
  defaultBranch: 'main',
  defaultBranchSha: sha,
  protectedBranches: ['main'],
  localBranches: ['main'],
  repairBranches: [],
  source: 'config',
});
const wm = (dir: string, wt = tmpDir('ng-wt-')) =>
  new WorkspaceManager({
    targetRepo: dir,
    worktreesDir: wt,
    defaultBranch: 'main',
    git: testGit,
    ledger: new FileIdempotencyLedger(path.join(tmpDir(), 'l.json')),
  });

describe('WorkspaceManager (F61)', () => {
  it('isolated worktree; main checkout and default branch untouched; out-of-scope detected; commit only when accepted', async () => {
    const { dir, sha } = repo();
    const m = wm(dir);
    const t = task('ws', { state: 'running' });
    const r = await m.create(t, sha);
    if (!r.ok) throw new Error(r.error.message);
    expect(r.value.branch).toMatch(/^nightguard\/ng-.*\/sonar-[0-9a-f]{8}$/);
    expect((await m.create(t, sha)).ok).toBe(true); // idempotent
    await fs.writeFile(path.join(r.value.path, 'a.ts'), 'const x = 1;\n');
    expect(await m.verifyIsolation(r.value, branchInfo(sha), ['a.ts'])).toMatchObject({
      verified: true,
      outOfScopeFiles: [],
    });
    await fs.writeFile(path.join(r.value.path, 'evil.ts'), 'x');
    expect(await m.verifyIsolation(r.value, branchInfo(sha), ['a.ts'])).toMatchObject({
      verified: false,
      outOfScopeFiles: ['evil.ts'],
    });
    await expect(m.commit(r.value, t, 'm')).rejects.toThrow(/ILLEGAL_STATE/);
    await m.reset(r.value);
    expect(await m.changedFiles(r.value)).toEqual([]);
    await fs.writeFile(path.join(r.value.path, 'a.ts'), 'const y = 2;\n');
    const c1 = await m.commit(r.value, { ...t, state: 'accepted' }, 'fix(nightguard): x');
    expect(await m.commit(r.value, { ...t, state: 'accepted' }, 'fix(nightguard): x')).toBe(c1); // idempotent
    expect(c1).not.toBe(sha);
    expect((await m.snapshot()).defaultSha).toBe(sha);
  }, 60_000);

  it.skipIf(process.platform === 'win32')(
    'reset undoes a changed file mode (npm sets one on `bin`)',
    async () => {
      const { dir, sha } = repo();
      const m = wm(dir);
      const r = await m.create(task('mode', { state: 'running' }), sha);
      if (!r.ok) throw new Error(r.error.message);
      const file = path.join(r.value.path, 'a.ts');
      await fs.chmod(file, 0o755);
      await m.reset(r.value);
      expect((await fs.stat(file)).mode & 0o111).toBe(0);
    },
  );

  it('push twice pushes once (ledger), never forces, and refuses a non-repair branch (F71)', async () => {
    const { dir, sha } = repo();
    const origin = tmpDir('ng-origin-');
    execFileSync('git', ['init', '-q', '--bare', origin]);
    execFileSync('git', ['remote', 'add', 'origin', origin], { cwd: dir });
    const pushes: string[][] = [];
    const m = new WorkspaceManager({
      targetRepo: dir,
      worktreesDir: tmpDir('ng-wt-'),
      defaultBranch: 'main',
      git: {
        run: (cwd, args) => {
          if (args[0] === 'push') pushes.push(args);
          return testGit.run(cwd, args);
        },
      },
      ledger: new FileIdempotencyLedger(path.join(tmpDir(), 'l.json')),
    });
    const r = await m.create(task('push', { state: 'running' }), sha);
    if (!r.ok) throw new Error(r.error.message);
    expect((await m.push(r.value)).ok).toBe(true);
    expect((await m.push(r.value)).ok).toBe(true);
    expect(pushes).toHaveLength(1);
    expect(pushes[0]!.some((a) => a.startsWith('--force') || a === '-f' || a.startsWith('+'))).toBe(false);
    const bad = await m.push({ ...r.value, branch: 'main' });
    expect(!bad.ok && bad.error.code).toBe('ISOLATION_FAILED');
  }, 60_000);

  it('ISOLATION_FAILED when the worktree dir already exists', async () => {
    const { dir, sha } = repo();
    const wt = tmpDir('ng-wt-');
    const t = task('exists', { state: 'running' });
    await fs.mkdir(path.join(wt, `sonar-${t.taskId.slice(2, 10)}`));
    const r = await wm(dir, wt).create(t, sha);
    expect(!r.ok && r.error.code).toBe('ISOLATION_FAILED');
  }, 30_000);
});

describe('VerificationPipeline (F54–F60) on a real worktree', () => {
  it('runs every check, decides, persists the result artifact and emits verify.* events', async () => {
    const { dir, sha } = repo();
    const m = wm(dir);
    const t = task('pipe', { state: 'verifying' });
    const ws = await m.create(t, sha);
    if (!ws.ok) throw new Error();
    await fs.writeFile(path.join(ws.value.path, 'a.ts'), 'const x = 1;\n');
    const cwds: string[] = [];
    const okRunner: CommandRunner = {
      run: async (s) => {
        cwds.push(`${s.id}@${s.cwd}`);
        const p = path.join(s.logDir, `${s.id}.log`);
        await fs.mkdir(s.logDir, { recursive: true });
        await fs.writeFile(p, ' Tests  3 passed (3)\n');
        return {
          command: s.argv.join(' '),
          cwd: s.cwd,
          exitCode: 0,
          durationMs: 1,
          stdoutPath: p,
          stderrPath: p,
          timedOut: false,
        } as CommandResult;
      },
    };
    const { store, bus, runsDir } = await fileHarness([t]);
    const rv = new RegressionVerifier((id) => path.join(runsDir, id, 'verification', 'baseline.json'));
    // No baseline recorded up front: the pipeline records it in a clean checkout of baseSha (F56).
    const pipeline = new VerificationPipeline({
      store,
      bus,
      workspace: m,
      branchAtStart: async () => branchInfo(sha),
      build: new BuildVerifier(okRunner),
      tests: new TestVerifier(okRunner),
      regression: rv,
      analysis: {
        analyse: async (_c, branch, revision) => ({
          analysis: { status: 'success', projectKey: 'k', branch, revision, analysisId: 'A' },
          qualityGate: {
            status: 'passed',
            sonarStatus: 'OK',
            conditions: [],
            retrievedAt: new Date().toISOString(),
          },
        }),
      },
      checkIssueResolved: async (plan, _ws, a) => ({
        issueId: plan.issueId,
        taskId: t.taskId,
        revision: a.revision,
        resolved: 'yes',
        evidence: 'issue closed',
      }),
      policy: new DefaultAcceptancePolicy(),
      commands: { build: 'npm run build', test: 'npm test', timeoutSec: 30 },
      runsDir,
    });
    const execution = {
      executionId: `x-${t.taskId}-1-repair`, // what the engine passes to verify()
      taskId: t.taskId,
      runId: RUN_ID,
      attempt: 1,
      promptId: 'p',
      status: 'succeeded',
      startedAt: new Date().toISOString(),
    } as RepairExecution;
    const plan = {
      planId: `p-${t.taskId}`,
      taskId: t.taskId,
      issueId: t.issueId,
      files: ['a.ts'],
      verification: {
        build: 'required',
        unitTests: 'required',
        regression: 'required',
        staticAnalysis: 'required',
        qualityGate: 'required',
        issueResolved: 'required',
      },
    } as unknown as RepairPlan;
    const result = await pipeline.verify(execution, plan, ws.value);
    expect(result).toMatchObject({ decision: 'accepted', reasons: [] });
    expect(await rv.loadBaseline(RUN_ID)).toMatchObject({ revision: sha, available: true, failing: [] });
    const baselineRun = cwds.find((c) => c.includes('baseline-'));
    expect(baselineRun).toBeDefined();
    expect(baselineRun).not.toContain(dir);
    await expect(fs.access(baselineRun!.split('@')[1]!)).rejects.toThrow(); // throw-away checkout removed
    // stored under the verify id, which the engine puts in task.lastExecutionId
    expect(
      await store.readArtifact(RUN_ID, verificationArtifactPath(`x-${t.taskId}-1-verify`)),
    ).toMatchObject({
      decision: 'accepted',
    });
    const types = await eventTypes(store);
    for (const e of [
      'verify.build',
      'verify.tests',
      'verify.regression',
      'verify.analysis',
      'verify.quality_gate',
      'verify.decision',
    ])
      expect(types).toContain(e);
  }, 60_000);
});

describe('PrService (F62, F71)', () => {
  const now = () => new Date().toISOString();
  const ws = { path: '/w', branch: `nightguard/${RUN_ID}/sonar-1`, baseSha: 'a', createdAt: now() };
  const gh = (existing: 'none' | 'marked' | 'unmarked') => {
    const created: string[] = [];
    const port: GitHubPort = {
      findPullRequestByHead: async (b) => ({
        ok: true,
        value:
          existing === 'none'
            ? null
            : {
                number: 5,
                title: '',
                head: b,
                base: 'main',
                author: 'a',
                state: 'open',
                draft: true,
                headSha: 's',
                updatedAt: now(),
                body:
                  existing === 'marked'
                    ? `x\n<!-- nightguard:task=${task('pr').taskId} run=${RUN_ID} -->`
                    : 'hand-made PR',
              },
      }),
      createPullRequest: async (p) => {
        created.push(p.body);
        return {
          ok: true,
          value: {
            number: 6,
            url: 'https://github.com/o/r/pull/6',
            head: p.head,
            base: p.base,
            draft: p.draft,
            createdAt: now(),
            reused: false,
          },
        };
      },
    };
    return { port, created };
  };
  async function svc(github: GitHubPort, decision: 'accepted' | 'rejected' | null) {
    const t = task('pr', { state: 'accepted', workspace: ws, lastExecutionId: 'x-1' });
    const { store, bus } = await fileHarness([t]);
    const result: VerificationResult = {
      taskId: t.taskId,
      executionId: 'x-1',
      revision: 'r1',
      decision: 'accepted',
      reasons: [],
      evidence: passingEvidence('r1', t.taskId),
      decidedAt: now(),
    };
    if (decision) await store.writeArtifact(RUN_ID, verificationArtifactPath('x-1'), { ...result, decision });
    const s = new PrService({
      github,
      ledger: new FileIdempotencyLedger(path.join(tmpDir(), 'l.json')),
      bus,
      readArtifact: (r, p) => store.readArtifact(r, p),
      defaultBranch: 'main',
      repoHtmlUrl: 'https://github.com/o/r',
    });
    return { s, t, result, store };
  }

  it('guard: needs accepted task AND persisted accepted result', async () => {
    const a = await svc(gh('none').port, null);
    expect((await a.s.createForAcceptedTask(a.t, a.result)).ok).toBe(false);
    const b = await svc(gh('none').port, 'rejected');
    const r = await b.s.createForAcceptedTask(b.t, b.result);
    expect(!r.ok && r.error.code).toBe('ILLEGAL_STATE');
    const c = await svc(gh('none').port, 'accepted');
    expect((await c.s.createForAcceptedTask({ ...c.t, state: 'verifying' }, c.result)).ok).toBe(false);
  });
  it('creates once (draft, verification table, marker), then reuses via ledger; emits pr.created / pr.reused', async () => {
    const { port, created } = gh('none');
    const { s, t, result, store } = await svc(port, 'accepted');
    const a = await s.createForAcceptedTask(t, result);
    const b = await s.createForAcceptedTask(t, result);
    expect(a.ok && a.value).toMatchObject({ number: 6, reused: false, draft: true });
    expect(b.ok && b.value).toMatchObject({ number: 6, reused: true });
    expect(created).toHaveLength(1);
    expect(created[0]).toContain(`<!-- nightguard:task=${t.taskId}`);
    expect(created[0]).toContain('| Quality gate | passed |');
    const types = await eventTypes(store);
    expect(types).toContain('pr.created');
    expect(types).toContain('pr.reused');
  });
  it('existing PR without the marker is never reused or duplicated (ILLEGAL_STATE)', async () => {
    const { port, created } = gh('unmarked');
    const { s, t, result } = await svc(port, 'accepted');
    const r = await s.createForAcceptedTask(t, result);
    expect(!r.ok && r.error.code).toBe('ILLEGAL_STATE');
    expect(created).toHaveLength(0);
  });
  it('reuses an existing marked PR found on GitHub, with its canonical URL', async () => {
    const { port, created } = gh('marked');
    const { s, t, result } = await svc(port, 'accepted');
    const r = await s.createForAcceptedTask(t, result);
    expect(r.ok && r.value).toMatchObject({ number: 5, reused: true, url: 'https://github.com/o/r/pull/5' });
    expect(created).toHaveLength(0);
  });
});

// Compile-time check: the concrete classes satisfy orchestration's ports.
import type * as Ports from '../../src/orchestration/ports.js';
import type { DefaultRecoveryService } from '../../src/recovery/RecoveryService.js';
import type { DefaultRetryPolicy } from '../../src/recovery/RetryPolicy.js';
import type { FileTaskRegistry } from '../../src/persistence/TaskRegistry.js';
type Assert<T extends true> = T;
export type _PortsSatisfied = [
  Assert<WorkspaceManager extends Ports.WorkspaceManager ? true : false>,
  Assert<VerificationPipeline extends Ports.VerificationPipeline ? true : false>,
  Assert<PrService extends Ports.PrService ? true : false>,
  Assert<DefaultRecoveryService extends Ports.RecoveryService ? true : false>,
  Assert<DefaultRetryPolicy extends Ports.RetryPolicy ? true : false>,
  Assert<FileTaskRegistry extends Ports.TaskRegistry ? true : false>,
];
