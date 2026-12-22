/**
 * VerificationPipeline with real commands, real worktrees and a target that has dependencies. Stand-ins:
 * SonarQube (analysis and issue check). The dependency is a local package, so npm needs no network.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { RepairPlan } from '../../src/contracts/maintenance.js';
import type { RepairExecution } from '../../src/contracts/repair.js';
import type { Task } from '../../src/contracts/tasks.js';
import type { Workspace } from '../../src/contracts/workspace.js';
import { FileIdempotencyLedger } from '../../src/persistence/IdempotencyLedger.js';
import { DefaultAcceptancePolicy } from '../../src/verification/AcceptancePolicy.js';
import { BuildVerifier, detectInstallCommand } from '../../src/verification/BuildVerifier.js';
import { NodeCommandRunner } from '../../src/verification/CommandRunner.js';
import { RegressionVerifier } from '../../src/verification/RegressionVerifier.js';
import { TestVerifier } from '../../src/verification/TestVerifier.js';
import { VerificationPipeline } from '../../src/verification/VerificationPipeline.js';
import type { PipelineDeps } from '../../src/verification/VerificationPipeline.js';
import { WorkspaceManager } from '../../src/workspace/WorkspaceManager.js';
import { RUN_ID, task } from '../fakes/fixtures.js';
import { eventTypes, fileHarness, testGit, tmpDir } from '../helpers/deeraj.js';

/** An npm project whose build and test scripts need the `checker` dev dependency. */
function npmProject() {
  const root = tmpDir('ng-npm-');
  const dir = join(root, 'repo');
  mkdirSync(join(dir, 'tools/checker'), { recursive: true });
  const write = (f: string, text: string) => writeFileSync(join(dir, f), text);
  const run = (cmd: string, ...args: string[]) =>
    execFileSync(cmd, args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  write('tools/checker/package.json', JSON.stringify({ name: 'checker', version: '1.0.0', bin: 'cli.cjs' }));
  write('tools/checker/cli.cjs', "#!/usr/bin/env node\nconsole.log(' Tests  2 passed (2)');\n");
  write(
    'package.json',
    JSON.stringify({
      name: 'target',
      version: '1.0.0',
      scripts: { build: 'checker', test: 'checker' },
      devDependencies: { checker: 'file:tools/checker' },
    }),
  );
  write('.gitignore', 'node_modules\n');
  write('a.ts', 'let x = 1;\n');
  const npm = process.platform === 'win32' ? ['cmd.exe', '/d', '/s', '/c', 'npm'] : ['npm'];
  run(npm[0]!, ...npm.slice(1), 'install', '--package-lock-only', '--no-audit', '--no-fund');
  run('git', 'init', '-q', '-b', 'main');
  for (const [k, v] of Object.entries({ 'user.email': 't@t', 'user.name': 't', 'core.autocrlf': 'false' }))
    run('git', 'config', k, v);
  run('git', 'add', '-A');
  run('git', 'commit', '-qm', 'init');
  return { root, dir, sha: run('git', 'rev-parse', 'HEAD'), git: (...a: string[]) => run('git', ...a) };
}

async function setup(o: { tasks?: string[]; commands?: Partial<PipelineDeps['commands']> } = {}) {
  const repo = npmProject();
  const jobs = (o.tasks ?? ['A']).map((k) => task(k, { state: 'verifying' }));
  const { store, bus, runsDir } = await fileHarness(jobs);
  const workspaces = new WorkspaceManager({
    targetRepo: repo.dir,
    worktreesDir: join(repo.root, 'worktrees'), // outside the target, as documented (matrix §6.2)
    defaultBranch: 'main',
    git: testGit,
    ledger: new FileIdempotencyLedger(join(repo.root, 'ledger.json')),
    bus,
  });
  const runner = new NodeCommandRunner(undefined, 500);
  const baselines: string[] = [];
  const pipeline = new VerificationPipeline({
    store,
    bus,
    runsDir,
    workspace: {
      verifyIsolation: workspaces.verifyIsolation.bind(workspaces),
      worktreeRevision: workspaces.worktreeRevision.bind(workspaces),
      withCleanCheckout: (sha, fn) => {
        baselines.push(sha);
        return workspaces.withCleanCheckout(sha, fn);
      },
    },
    branchAtStart: async () => ({
      current: 'main',
      detached: false,
      headSha: repo.sha,
      defaultBranch: 'main',
      defaultBranchSha: repo.sha,
      protectedBranches: ['main'],
      localBranches: ['main'],
      repairBranches: [],
      source: 'config',
    }),
    build: new BuildVerifier(runner),
    tests: new TestVerifier(runner),
    regression: new RegressionVerifier((id) => join(runsDir, id, 'verification', 'baseline.json')),
    analysis: {
      analyse: async (_c, branch, revision) => ({
        analysis: { status: 'success', projectKey: 'k', branch, revision, analysisId: 'A' },
        qualityGate: { status: 'passed', sonarStatus: 'OK', conditions: [], retrievedAt: '' },
      }),
    },
    checkIssueResolved: async (plan, _ws, a) => ({
      issueId: plan.issueId,
      taskId: plan.taskId,
      revision: a.revision,
      resolved: 'yes',
      evidence: 'stand-in',
    }),
    policy: new DefaultAcceptancePolicy(),
    commands: { build: 'npm run build', test: 'npm test', timeoutSec: 120, ...o.commands },
  });
  const verify = async (t: Task, signal?: AbortSignal) => {
    const ws = await workspaces.create(t, repo.sha);
    if (!ws.ok) throw new Error(ws.error.message);
    writeFileSync(join(ws.value.path, 'a.ts'), 'const x = 1;\n');
    const execution = { executionId: 'x', taskId: t.taskId, runId: RUN_ID, attempt: 1 } as RepairExecution;
    const plan = {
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
    } as RepairPlan;
    return { ws: ws.value as Workspace, result: await pipeline.verify(execution, plan, ws.value, signal) };
  };
  return { repo, jobs, verify, workspaces, store, runsDir, baselines };
}

describe('VerificationPipeline on a target with dependencies', () => {
  it('installs them in the worktree and in the baseline checkout; the main checkout is untouched', async () => {
    const s = await setup();
    const { ws, result } = await s.verify(s.jobs[0]!);
    expect(result).toMatchObject({ decision: 'accepted', reasons: [] });
    expect(result.evidence.regression).toMatchObject({ status: 'passed', baselineAvailable: true });
    expect(existsSync(join(ws.path, 'node_modules/checker'))).toBe(true);
    expect(existsSync(join(s.repo.dir, 'node_modules'))).toBe(false);
    expect(s.repo.git('status', '--porcelain')).toBe('');
    expect(await s.workspaces.changedFiles(ws)).toEqual(['a.ts']);
    const types = await eventTypes(s.store);
    expect(types).toContain('workspace.created');
    expect(types).toContain('verify.issue_resolution');
  }, 120_000);

  it('two tasks at once share one baseline run', async () => {
    const s = await setup({ tasks: ['A', 'B'] });
    const done = await Promise.all(s.jobs.map((t) => s.verify(t)));
    expect(done.map((d) => d.result.decision)).toEqual(['accepted', 'accepted']);
    expect(s.baselines).toHaveLength(1);
  }, 180_000);

  it('a failing install rejects the repair and says why; it is not kept as the baseline', async () => {
    const s = await setup({ commands: { install: 'node -e process.exit(7)' } });
    const { result } = await s.verify(s.jobs[0]!);
    expect(result.decision).toBe('rejected');
    expect(result.evidence.build).toMatchObject({
      status: 'failed',
      reason: expect.stringContaining('dependencies could not be installed') as string,
      command: { exitCode: 7 },
    });
    expect(result.reasons).toEqual(expect.arrayContaining(['build_failed', 'tests_unavailable']));
    expect(existsSync(join(s.runsDir, RUN_ID, 'verification', 'baseline.json'))).toBe(false);
  }, 60_000);

  it('an abort stops the running command and stores no result', async () => {
    const s = await setup({ commands: { build: 'node -e setInterval(Object,1000)' } });
    const stop = new AbortController();
    const running = s.verify(s.jobs[0]!, stop.signal);
    setTimeout(() => stop.abort(), 6_000);
    await expect(running).rejects.toThrow(/cancelled/);
    const dirs = readdirSync(join(s.runsDir, RUN_ID, 'verification'));
    for (const d of dirs)
      expect(existsSync(join(s.runsDir, RUN_ID, 'verification', d, 'result.json'))).toBe(false);
  }, 60_000);
});

describe('detectInstallCommand', () => {
  it.each([
    [['package.json', 'package-lock.json'], 'npm ci'],
    [['package.json', 'pnpm-lock.yaml'], 'pnpm install --frozen-lockfile'],
    [['package.json', 'yarn.lock'], 'yarn install --frozen-lockfile'],
    [['package.json', 'yarn.lock', '.yarnrc.yml'], 'yarn install --immutable'],
    [['package.json'], undefined],
    [['go.mod'], undefined],
  ])('%j → %s', (files, expected) => {
    const dir = tmpDir();
    for (const f of files) writeFileSync(join(dir, f), f === 'package.json' ? '{}' : '');
    const argv = detectInstallCommand(dir);
    if (expected === undefined) expect(argv).toBeUndefined();
    else expect(argv?.join(' ')).toContain(expected);
  });
  it('without a lockfile it installs what package.json declares, and writes no lockfile', () => {
    const dir = tmpDir();
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { x: '1' } }));
    expect(detectInstallCommand(dir)).toEqual(expect.arrayContaining(['install', '--no-package-lock']));
    expect(readFileSync(join(dir, 'package.json'), 'utf8')).toContain('"x"');
  });
});
