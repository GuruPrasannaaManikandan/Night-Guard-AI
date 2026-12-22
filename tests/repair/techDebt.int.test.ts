/**
 * Doc 02's real services inside the real engine: real Omega runtime and supervisor, real git worktrees, a
 * stand-in Tirion process. SonarQube, verification and publishing are fakes.
 * Covers F13–F15, F49, F51–F53 and scenario X-02. It is not evidence of a real Tirion repair.
 */
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { SonarIssue } from '../../src/contracts/maintenance.js';
import type { AnalysisResult } from '../../src/contracts/verification.js';
import type { SonarClient } from '../../src/integrations/sonarqube/index.js';
import { CliTirionAdapter } from '../../src/integrations/tirion/index.js';
import { prepareRun } from '../../src/orchestration/composition.js';
import { createTechDebtServices, repairHistory } from '../../src/repair/index.js';
import type { TirionExecutionRecord } from '../../src/repair/index.js';
import { resolveLimits } from '../../src/runtime/limits.js';
import { REDACTOR, RUN_ID, harness, session } from '../fakes/fixtures.js';
import { nightguardModel } from '../fakes/omegaModels.js';
import { fakeServices } from '../fakes/services.js';
import type { FakeOptions } from '../fakes/services.js';
import { git, targetRepo } from '../helpers/gitRepo.js';

const FAKE = fileURLToPath(new URL('../fixtures/fake-tirion.mjs', import.meta.url));
const FIXED = { write: { 'src/a.ts': 'export const a = 2;\n' } };

async function run(
  script: object,
  o: FakeOptions & {
    timeoutSec?: number;
    graceMs?: number;
    stop?: boolean;
    binary?: string;
    noFullScan?: boolean;
  } = {},
) {
  const repo = targetRepo({ 'src/a.ts': 'import x from "x";\nexport const a = 1;\n', 'src/b.ts': 'b\n' });
  const h = await harness();
  const runsDir = mkdtempSync(join(tmpdir(), 'ng-runs-'));
  const issue: SonarIssue = {
    key: 'K1',
    rule: 'typescript:S1128',
    type: 'CODE_SMELL',
    severity: 'MINOR',
    component: 'p:src/a.ts',
    filePath: 'src/a.ts',
    line: 1,
    message: `Remove this unused import. FAKE_TIRION ${JSON.stringify(script)}`,
    status: 'OPEN',
    tags: [],
  };
  let open: SonarIssue[] = [issue];
  let complete = true;
  let branches: Record<string, 'SHORT' | 'LONG'> = { 'nightguard/x': 'LONG' };
  let scanStatus: AnalysisResult['status'] = 'success';
  const scans: { branch: string; logDir: string; signal?: AbortSignal }[] = [];
  const searched: (string | undefined)[] = [];
  const sonar = {
    searchIssues: async (q: { branch?: string }) => {
      searched.push(q.branch);
      // As SonarQube does: only a long-lived branch lists issues that also exist on main.
      const issues = q.branch && branches[q.branch] !== 'LONG' ? [] : open;
      const meta = { total: issues.length, fetched: issues.length, complete, pages: 1, retrievedAt: '' };
      return { ok: true, value: { issues, meta } };
    },
    getBranchType: async (name: string) => ({ ok: true, value: branches[name] }),
    getRule: async (key: string) => ({
      ok: true,
      value: { key, name: 'Unused import', mdDesc: 'Remove it.' },
    }),
  } as unknown as SonarClient;
  const mine = createTechDebtServices({
    runId: RUN_ID,
    config: {
      repository: { path: repo.root, exclude: [], protectedPaths: [] },
      sonar: {
        baseUrl: 'https://sonarcloud.io',
        organization: 'o',
        projectKey: 'p',
        analysisMode: 'branch',
        issueFilter: { types: [], severities: [], rules: [] },
      },
      tirion: {
        binary: 'unused',
        mode: 'build',
        permissionMode: 'fail-on-ask',
        timeoutSec: o.timeoutSec ?? 60,
        maxModelRequests: 5,
        extraArgs: [],
      },
      verification: {
        testCommand: 'npm test',
        regression: true,
        commandTimeoutSec: 60,
        qualityGateTimeoutSec: 60,
      },
      logging: { level: 'info', runsDir, maxLogFileMB: 1 },
    },
    sonarToken: 'unused',
    store: h.store,
    bus: h.bus,
    redactor: REDACTOR,
    sonar,
    ...(o.noFullScan
      ? {}
      : {
          analysis: () => ({
            analyse: async (
              _cwd: string,
              branch: string,
              revision: string,
              logDir: string,
              signal?: AbortSignal,
            ) => {
              scans.push({ branch, logDir, ...(signal ? { signal } : {}) });
              return { analysis: { status: scanStatus, projectKey: 'p', branch, revision } };
            },
          }),
        }),
    tirion: new CliTirionAdapter({
      binary: o.binary ?? process.execPath,
      prefixArgs: [FAKE],
      runsDir,
      redactor: REDACTOR,
    }),
  });
  const base = fakeServices(h.store, {
    ...(o.verdicts ? { verdicts: o.verdicts } : {}),
  });
  const verdicts = [...(o.verdicts?.K1 ?? ['accepted'])];
  const services = {
    ...base,
    ...mine,
    repository: {
      ...base.repository,
      connect: async () => ({
        ok: true as const,
        value: { ...base.repository.getContext(), rootPath: repo.root },
      }),
    },
    scanner: {
      scan: async () => ({
        rootPath: repo.root,
        scannedAt: '',
        files: [{ path: 'src/a.ts', sizeBytes: 40 }],
        manifests: [],
        projectTypes: ['node'],
        detectedCommands: {},
        warnings: [],
        truncated: false,
      }),
    },
    branches: {
      detect: async () => {
        const b = await base.branches.detect(base.repository.getContext());
        return b.ok ? { ok: true as const, value: { ...b.value, defaultBranchSha: repo.baseSha } } : b;
      },
    },
    workspaces: {
      ...base.workspaces,
      create: async () => ({ ok: true as const, value: repo.worktree('t1') }),
      reset: async (ws: { path: string }) => {
        git(ws.path, 'reset', '-q', '--hard', repo.baseSha);
        git(ws.path, 'clean', '-fdxq');
      },
    },
    verification: {
      verify: async (...a: Parameters<typeof base.verification.verify>) => {
        const r = await base.verification.verify(...a);
        const decision = verdicts.shift() ?? 'accepted';
        return { ...r, decision, reasons: decision === 'rejected' ? ['tests_failed'] : [] };
      },
    },
  };
  const prepared = await prepareRun({
    runId: RUN_ID,
    bus: h.bus,
    services,
    omega: {
      model: 'scripted',
      storeDir: mkdtempSync(join(tmpdir(), 'ng-omega-')),
      maxRunDurationMs: 30_000,
      providers: [nightguardModel()],
    },
    limits: {
      ...resolveLimits({
        limits: {
          maxConcurrentTasks: 1,
          maxTasksPerRun: 5,
          maxAttempts: 2,
          maxDurationMinutes: 30,
          rediscoverEveryMinutes: 60,
          stopWhenIdle: true,
        },
      }),
      tirionTimeoutSec: o.timeoutSec ?? 60,
    },
    tirionSecretEnv: [],
    ...(o.graceMs !== undefined ? { tirionGraceMs: o.graceMs } : {}),
    discoverInputs: { repositoryPath: repo.root, exclude: [] },
  });
  if (!prepared.ok) throw new Error(prepared.error.message);
  const p = prepared.value;
  const done = p.engine.start({ ...session(), baseSha: repo.baseSha });
  if (o.stop) {
    for (let i = 0; i < 200 && p.subagentSessions.size === 0; i++)
      await new Promise((r) => setTimeout(r, 25));
    await p.engine.requestStop('SIGTERM');
  }
  await done;
  await p.runtime.dispose();
  const state = h.store.states.get(RUN_ID);
  const [task] = Object.values(state?.tasks ?? {});
  const [plan] = Object.values(state?.plans ?? {});
  if (!task || !plan) throw new Error('no task was planned');
  const record = (attempt = 1) =>
    h.store.artifacts.get(
      `runs/${RUN_ID}/tirion/x-${task.taskId}-${attempt}-repair.record.json`,
    ) as TirionExecutionRecord;
  return {
    ...h,
    repo,
    runsDir,
    mine,
    task,
    plan,
    record,
    calls: base.calls,
    setOpen: (i: SonarIssue[], c = true) => ((open = i), (complete = c)),
    setBranches: (b: typeof branches, s: AnalysisResult['status'] = 'success') => (
      (branches = b),
      (scanStatus = s)
    ),
    scans,
    searched,
    issue,
  };
}

describe('tech-debt repair through the engine', () => {
  it('repairs, records the change and never touches the default branch', async () => {
    const r = await run(FIXED);
    expect(r.task).toMatchObject({ state: 'accepted', attempt: 1 });
    expect(git(r.repo.root, 'rev-parse', 'main')).toBe(r.repo.baseSha);
    expect(git(r.repo.root, 'status', '--porcelain')).toBe('');
    expect(r.record()).toMatchObject({ status: 'succeeded', attempt: 1, tirion: { exitCode: 0 } });
    expect(readFileSync(r.record().patchPath ?? '', 'utf8')).toContain('+export const a = 2;');
    expect(r.store.eventsOf('tirion.finished')[0]?.data).toMatchObject({
      exitCode: 0,
      classification: 'success',
      changedFiles: ['src/a.ts'],
    });
    for (const t of ['sonar.issues_retrieved', 'plan.created', 'tirion.started'] as const) {
      expect(r.store.eventsOf(t), t).toHaveLength(1);
    }
  });

  it('X-02: a run without a change fails with no_change and no pull request', async () => {
    const r = await run({});
    expect(r.task).toMatchObject({ state: 'failed', stateReason: 'no_change' });
    expect(r.calls.some((c) => c.startsWith('pr:'))).toBe(false);
  });

  it('F15: a rejected and an accepted attempt give two repair records; the retry says what went wrong', async () => {
    const r = await run(FIXED, { verdicts: { K1: ['rejected', 'accepted'] } });
    expect(r.task).toMatchObject({ state: 'accepted', attempt: 2 });
    const h = await repairHistory(r.store, { runId: RUN_ID, taskId: r.task.taskId });
    expect(h.map((x) => [x.attempt, x.status, x.issueId])).toEqual([
      [1, 'succeeded', 'sonar:K1'],
      [2, 'succeeded', 'sonar:K1'],
    ]);
    const prompt = readFileSync(join(r.runsDir, RUN_ID, 'prompts', `${r.task.taskId}-2.md`), 'utf8');
    expect(prompt).toContain('not accepted: tests_failed');
  });

  it('F15: a failed and a successful Tirion run are both listed', async () => {
    const r = await run({ attempts: [{ exit: 1 }, FIXED] });
    const h = await repairHistory(r.store, { runId: RUN_ID });
    expect(h.map((x) => [x.attempt, x.status])).toEqual([
      [1, 'failed'],
      [2, 'succeeded'],
    ]);
    expect(h[0]?.error?.code).toBe('TIRION_FAILED');
  });

  it.each([
    ['an edit outside the plan', { write: { 'src/a.ts': 'x', 'src/b.ts': 'x' } }, 'CHANGE_OUT_OF_SCOPE'],
    ['a commit', { ...FIXED, git: [['commit', '-qam', 'sneaky']] }, 'CHANGE_OUT_OF_SCOPE'],
    ['a permission request', { exit: 1, class: 'permission_fail' }, 'TIRION_PERMISSION_DENIED'],
    ['a bad command line', { exit: 2, noResult: true }, 'TIRION_BAD_INVOCATION'],
    ['no provider', { exit: 1, stderr: 'error: no provider is configured' }, 'TIRION_AUTH_MISSING'],
  ])('%s is not retried and never accepted', async (_n, script, code) => {
    const r = await run(script);
    expect(r.task.lastError?.code).toBe(code);
    expect(r.task).toMatchObject({ attempt: 1 });
    expect(['failed', 'awaiting_human_review']).toContain(r.task.state);
    expect(r.record().status).toBe('failed');
  });

  it('a missing Tirion binary is reported once, not retried', async () => {
    const r = await run(FIXED, { binary: 'tirion-does-not-exist' });
    expect(r.task.lastError?.code).toBe('TIRION_NOT_INSTALLED');
    expect(r.task).toMatchObject({ state: 'failed', attempt: 1 });
  });

  it('a malformed result file is retried, then fails', async () => {
    const r = await run({ raw: '{oops', ...FIXED });
    expect(r.task).toMatchObject({ state: 'failed', attempt: 2, stateReason: 'retries_exhausted' });
    expect(r.task.lastError?.code).toBe('TIRION_OUTPUT_MALFORMED');
  });

  it('F51: timeout and cancellation are recorded as such, never as succeeded', async () => {
    const slow = await run({ ...FIXED, hang: true }, { timeoutSec: 1, graceMs: 0 });
    expect(slow.record()).toMatchObject({ status: 'timed_out' });
    expect(slow.task.lastError?.code).toBe('TIRION_TIMEOUT');
    const stopped = await run({ hang: true }, { stop: true });
    expect(stopped.record().status).toBe('cancelled');
    expect(stopped.task.state).toBe('interrupted');
  }, 40_000);

  it('F14: yes, no and inconclusive', async () => {
    const r = await run(FIXED);
    const ws = { path: r.repo.root, branch: 'nightguard/x', baseSha: r.repo.baseSha, createdAt: '' };
    const check = (status: AnalysisResult['status']) =>
      r.mine.repair.checkIssueResolved(r.plan, ws, { status, projectKey: 'p', revision: 'rev' });
    expect(await check('success')).toMatchObject({ resolved: 'no', revision: 'rev' }); // still reported
    r.setOpen([]);
    expect(await check('success')).toMatchObject({ resolved: 'yes', issueId: 'sonar:K1' });
    expect(await check('unavailable')).toMatchObject({ resolved: 'inconclusive' });
    r.setOpen([], false);
    expect(await check('success')).toMatchObject({ resolved: 'inconclusive' });
    expect(r.scans).toEqual([]); // a long-lived branch needs no second scan
  });

  it('F14: a short-lived branch hides open issues, so the answer comes from a full scan', async () => {
    const r = await run(FIXED);
    const ws = { path: r.repo.root, branch: 'nightguard/x', baseSha: r.repo.baseSha, createdAt: '' };
    const check = (more: Partial<AnalysisResult> = {}) =>
      r.mine.repair.checkIssueResolved(r.plan, ws, {
        status: 'success',
        projectKey: 'p',
        revision: 'rev',
        ...more,
      });
    const full = 'nightguard-full/x';
    r.setBranches({ 'nightguard/x': 'SHORT', [full]: 'LONG' });
    expect(await check()).toMatchObject({ resolved: 'no' }); // was `yes` before the fix
    expect(r.scans[0]?.branch).toBe(full);
    expect(r.scans[0]?.logDir).toContain('sonar-full');
    expect(r.searched.at(-1)).toBe(full);
    expect(await check({ pullRequest: '7' })).toMatchObject({ resolved: 'no' });
    r.setOpen([]);
    expect(await check()).toMatchObject({ resolved: 'yes' });

    // `nightguard stop` and the time limit of the verification end the second scan as well
    const { signal } = new AbortController();
    const done: AnalysisResult = { status: 'success', projectKey: 'p', revision: 'rev' };
    await r.mine.repair.checkIssueResolved(r.plan, ws, done, signal);
    expect(r.scans.at(-1)?.signal).toBe(signal);

    r.setBranches({ 'nightguard/x': 'SHORT', [full]: 'LONG' }, 'failed');
    expect(await check()).toMatchObject({ resolved: 'inconclusive' });
    r.setBranches({ 'nightguard/x': 'SHORT', [full]: 'SHORT' }); // the pattern was not set in SonarQube
    expect((await check()).evidence).toContain('nightguard-full/.*');
    r.setBranches({}); // never analysed: SonarQube answers "0 issues", not an error
    expect(await check()).toMatchObject({ resolved: 'inconclusive' });
  });

  it('F14: without a full scan a short-lived branch is inconclusive, never yes', async () => {
    const r = await run(FIXED, { noFullScan: true });
    r.setBranches({ 'nightguard/x': 'SHORT' });
    r.setOpen([]);
    const ws = { path: r.repo.root, branch: 'nightguard/x', baseSha: r.repo.baseSha, createdAt: '' };
    const got = await r.mine.repair.checkIssueResolved(r.plan, ws, {
      status: 'success',
      projectKey: 'p',
      revision: 'rev',
    });
    expect(got).toMatchObject({ resolved: 'inconclusive' });
  });
});
