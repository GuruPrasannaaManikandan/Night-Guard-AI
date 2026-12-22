import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execa } from 'execa';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runDoctorCommand } from '../../src/cli/commands/doctor.js';
import { runResumeCommand } from '../../src/cli/commands/resume.js';
import { runStartCommand } from '../../src/cli/commands/run.js';
import type { CliIo } from '../../src/cli/deps.js';
import { STATE_SCHEMA_VERSION } from '../../src/contracts/index.js';
import type { RunState } from '../../src/contracts/index.js';
import { fail, makeError, ok } from '../../src/core/errors.js';
import type { GitHubAdapter } from '../../src/integrations/github/GitHubAdapter.js';
import { ExecaGit } from '../../src/repository/git.js';
import { computeRepositoryId } from '../../src/repository/RepositoryAdapter.js';
import { MemoryStateStore } from '../fakes/MemoryStateStore.js';

// Run directly against src/cli.ts via Node TS loader so CLI tests work on a clean checkout BEFORE build!
const REGISTER_TS = pathToFileURL(resolve(process.cwd(), 'tests', 'fixtures', 'register-ts.mjs')).href;
const CLI_ENTRY = resolve(process.cwd(), 'src', 'cli.ts');
const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function captureIo(): { io: CliIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
    },
  };
}

async function runCli(args: string[], opts: { cwd: string; env?: Record<string, string | undefined> }) {
  return execa(
    process.execPath,
    ['--experimental-transform-types', '--import', REGISTER_TS, CLI_ENTRY, ...args],
    {
      cwd: opts.cwd,
      env: {
        ...process.env,
        GITHUB_TOKEN: '',
        SONAR_TOKEN: '',
        OPENAI_API_KEY: '',
        ANTHROPIC_API_KEY: '',
        ...(opts.env ?? {}),
      },
      reject: false,
      shell: false,
    },
  );
}

async function initTempGitRepo(dir: string): Promise<string> {
  const git = new ExecaGit();
  await git.run(dir, ['init', '-b', 'main']);
  await git.run(dir, ['config', 'user.email', 'test@nightguard.local']);
  await git.run(dir, ['config', 'user.name', 'NightGuard Test']);
  writeFileSync(join(dir, 'index.ts'), 'export const v = 1;\n', 'utf8');
  await git.run(dir, ['add', '.']);
  await git.run(dir, ['commit', '-m', 'init']);
  return (await git.revParse(dir, ['HEAD'])).stdout.trim();
}

function writeSampleRun(
  runsDir: string,
  runId: string,
  stateOverride: Partial<RunState['session']> = {},
): string {
  const runDir = join(runsDir, runId);
  mkdirSync(runDir, { recursive: true });

  const state: RunState = {
    schemaVersion: STATE_SCHEMA_VERSION,
    session: {
      runId,
      repositoryId: 'abcdef123456',
      state: 'completed',
      startedAt: '2026-12-22T01:30:05.000Z',
      endedAt: '2026-12-22T01:45:05.000Z',
      baseSha: '1111111111111111',
      options: {
        unattended: true,
        detach: false,
        maxDurationMinutes: 480,
        maxTasks: 20,
        dryRun: false,
        workflows: ['tech_debt'],
      },
      configHash: '0000111122223333',
      host: { hostname: 'test-host', pid: 999999, platform: 'linux', node: '24.15.0' },
      ...stateOverride,
    },
    workflows: [],
    tasks: {
      't-1111111111111111': {
        taskId: 't-1111111111111111',
        runId,
        kind: 'sonar_issue',
        issueId: 'sonar:abc',
        title: 'Clean unused import',
        priority: 'medium',
        score: 40,
        state: 'interrupted',
        stage: 'repair',
        attempt: 1,
        maxAttempts: 2,
        dependsOn: [],
        createdAt: '2026-12-22T01:30:10.000Z',
        updatedAt: '2026-12-22T01:35:00.000Z',
      },
    },
    agents: {
      scout: { agentId: 'scout', status: 'idle', updatedAt: '2026-12-22T01:31:00.000Z' },
      planner: { agentId: 'planner', status: 'idle', updatedAt: '2026-12-22T01:32:00.000Z' },
      repair: {
        agentId: 'repair',
        status: 'running',
        currentTaskId: 't-1111111111111111',
        updatedAt: '2026-12-22T01:35:00.000Z',
      },
      verifier: { agentId: 'verifier', status: 'idle', updatedAt: '2026-12-22T01:30:05.000Z' },
      reporter: { agentId: 'reporter', status: 'idle', updatedAt: '2026-12-22T01:30:05.000Z' },
    },
    plans: {},
    issues: {},
    discoveries: {},
    lastCheckpointSeq: 1,
    updatedAt: '2026-12-22T01:35:00.000Z',
  };

  writeFileSync(join(runDir, 'state.json'), JSON.stringify(state, null, 2), 'utf8');
  writeFileSync(
    join(runDir, 'night-shift.log'),
    [
      `2026-12-22T01:30:05.000Z [INFO] [run ${runId}] [agent=scout] session.started`,
      `2026-12-22T01:32:00.000Z [ERROR] [run ${runId}] [agent=repair] [task=t-1111111111111111] agent.failed code=TIRION_TIMEOUT`,
    ].join('\n') + '\n',
    'utf8',
  );
  writeFileSync(
    join(runDir, 'events.jsonl'),
    [
      JSON.stringify({
        eventId: '01J00000000000000000000001',
        seq: 1,
        ts: '2026-12-22T01:30:05.000Z',
        runId,
        type: 'session.started',
        agentId: 'scout',
        status: 'started',
        data: {},
      }),
      JSON.stringify({
        eventId: '01J00000000000000000000002',
        seq: 2,
        ts: '2026-12-22T01:32:00.000Z',
        runId,
        type: 'agent.failed',
        agentId: 'repair',
        taskId: 't-1111111111111111',
        status: 'failed',
        data: { reason: 'timeout' },
      }),
    ].join('\n') + '\n',
    'utf8',
  );
  writeFileSync(
    join(runsDir, 'index.json'),
    JSON.stringify([{ runId, state: state.session.state, startedAt: state.session.startedAt }], null, 2),
    'utf8',
  );
  return runDir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

// Each CLI spawn takes several seconds (TS transform + imports), more on Windows.
describe('F88-F95 — CLI end-to-end and runtime truthfulness tests', { timeout: 300_000 }, () => {
  it('F88 & F89: init creates files, refuses overwrite without --force (exit 3), config show masks secrets', async () => {
    const dir = createTempDir('ng-cli-init-');

    const first = await runCli(['init', '--repo', '../demo'], { cwd: dir });
    expect(first.exitCode).toBe(0);
    expect(existsSync(join(dir, 'nightguard.config.json'))).toBe(true);
    expect(existsSync(join(dir, '.env.example'))).toBe(true);
    expect(existsSync(join(dir, '.gitignore'))).toBe(true);
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toContain('.nightguard/');

    const originalCfg = readFileSync(join(dir, 'nightguard.config.json'), 'utf8');
    const second = await runCli(['init'], { cwd: dir });
    expect(second.exitCode).toBe(3);
    expect(readFileSync(join(dir, 'nightguard.config.json'), 'utf8')).toBe(originalCfg);

    const forced = await runCli(['init', '--repo', '.', '--force'], { cwd: dir });
    expect(forced.exitCode).toBe(0);

    const cfgShow = await runCli(['config', 'show', '--json'], {
      cwd: dir,
      env: { GITHUB_TOKEN: 'ghp_1234567890abcdef1234' },
    });
    expect(cfgShow.exitCode).toBe(0);
    const parsed = JSON.parse(cfgShow.stdout);
    expect(parsed.secrets.GITHUB_TOKEN).toBe('ghp_****1234');
    expect(cfgShow.stdout).not.toContain('ghp_1234567890abcdef1234');
  });

  it('F95: doctor runs live checks, delegates to OmegaRuntimeFactory.probe & SonarClient, exits 3 on failure', async () => {
    const dir = createTempDir('ng-cli-doc-');
    await initTempGitRepo(dir);
    await runCli(['init', '--repo', '.'], { cwd: dir });
    const cfgPath = join(dir, 'nightguard.config.json');
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    cfg.repository.defaultBranchOverride = 'main';
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');

    const okRes = await runCli(['doctor', '--only', 'node,git,config,repo', '--json'], { cwd: dir });
    expect(okRes.exitCode).toBe(0);
    expect(JSON.parse(okRes.stdout).ok).toBe(true);

    // Live omegaProbe + sonarClient delegation
    const { io, out } = captureIo();
    const omegaProbe = vi.fn().mockResolvedValue(ok('OK'));
    const sonarClient = {
      validateAuth: vi.fn().mockResolvedValue(ok({ valid: true })),
      getProject: vi.fn().mockResolvedValue(ok({ key: 'demo', name: 'Demo', organization: 'org' })),
      getQualityGate: vi.fn(),
    };

    const code = await runDoctorCommand(
      { only: 'omega.model,sonar.auth,sonar.project', json: true },
      { cwd: dir, env: { OMEGA_MODEL: 'openai:gpt-4o-mini' }, io, omegaProbe, sonarClient },
    );
    expect(code).toBe(0);
    expect(omegaProbe).toHaveBeenCalledTimes(1);
    expect(sonarClient.validateAuth).toHaveBeenCalledTimes(1);
    expect(sonarClient.getProject).toHaveBeenCalledTimes(1);
    expect(JSON.parse(out.join('\n')).ok).toBe(true);
  });

  it('F90: run fails truthfully without composed engine, rejects naive --start-at & BRANCH_UNKNOWN, enforces atomic lock', async () => {
    const dir = createTempDir('ng-cli-run-');
    await initTempGitRepo(dir);
    await runCli(['init', '--repo', '.'], { cwd: dir });

    // Without defaultBranchOverride or remote -> BRANCH_UNKNOWN refuses to start (exit 3), never baseSha=''
    const noBranch = await runCli(['run', '--dry-run'], { cwd: dir });
    expect(noBranch.exitCode).toBe(3);

    const cfgPath = join(dir, 'nightguard.config.json');
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    cfg.repository.defaultBranchOverride = 'main';
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');

    // Deferred --cron exits 2
    const cronRes = await runCli(['run', '--cron', '0 2 * * *'], { cwd: dir });
    expect(cronRes.exitCode).toBe(2);
    expect(cronRes.stderr).toContain('not implemented (P2)');

    // --start-at without timezone offset rejected with CONFIG_INVALID (exit 3)
    const naiveTs = await runCli(['run', '--dry-run', '--start-at', '2099-01-01T00:00:00'], { cwd: dir });
    expect(naiveTs.exitCode).toBe(3);
    expect(naiveTs.stderr).toContain('CONFIG_INVALID');

    // Non-dry-run without composed engine MUST fail loudly (exit 2) — NEVER print "started" or exit 0!
    const noEngine = await runCli(['run'], { cwd: dir });
    expect(noEngine.exitCode).toBe(2);
    expect(noEngine.stdout).not.toContain('started');
    expect(existsSync(join(dir, 'runs'))).toBe(false);

    // Real --start-at actually waits until the future UTC timestamp
    const targetIso = new Date(Date.now() + 250).toISOString();
    const startBefore = Date.now();
    const delayed = await runStartCommand(
      { dryRun: true, startAt: targetIso, json: true },
      { cwd: dir, env: {}, io: captureIo().io },
    );
    expect(delayed).toBe(0);
    expect(Date.now() - startBefore).toBeGreaterThanOrEqual(150);

    // Concurrent atomic lock: two simultaneous runs race on the same repo -> exactly one starts (0), one gets RUN_LOCKED (6)
    const raceStartAt = new Date(Date.now() + 400).toISOString();
    const [raceA, raceB] = await Promise.all([
      runStartCommand(
        { dryRun: true, startAt: raceStartAt, json: true },
        { cwd: dir, env: {}, io: captureIo().io },
      ),
      runStartCommand(
        { dryRun: true, startAt: raceStartAt, json: true },
        { cwd: dir, env: {}, io: captureIo().io },
      ),
    ]);
    expect([raceA, raceB].sort((a, b) => a - b)).toEqual([0, 6]);

    // Existing live lock holder also causes exit 6 (RUN_LOCKED)
    const repoId = computeRepositoryId([], dir);
    mkdirSync(join(dir, '.nightguard', 'locks'), { recursive: true });
    writeFileSync(
      join(dir, '.nightguard', 'locks', `${repoId}.lock`),
      JSON.stringify({ runId: 'ng-active', pid: process.pid, createdAt: new Date().toISOString() }),
      'utf8',
    );
    const lockedRes = await runCli(['run', '--dry-run'], { cwd: dir });
    expect(lockedRes.exitCode).toBe(6);
  });

  it('F90 (C18 & F74): run delegates to runSession & spawnDetached with --internal-child --run-id', async () => {
    const dir = createTempDir('ng-cli-orches-');
    await initTempGitRepo(dir);
    await runCli(['init', '--repo', '.'], { cwd: dir });
    const cfgPath = join(dir, 'nightguard.config.json');
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    cfg.repository.defaultBranchOverride = 'main';
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');

    const { io, out } = captureIo();
    const store = new MemoryStateStore();
    const mockRunSession = vi.fn().mockImplementation(async (input) => {
      input.onStarted?.('ng-20261222-100000-abcdef');
      return {
        runId: 'ng-20261222-100000-abcdef',
        state: 'completed',
        reason: 'done',
        completed: 1,
        failed: 0,
        exitCode: 0,
      };
    });

    const code = await runStartCommand(
      { unattended: true, json: true },
      {
        cwd: dir,
        env: {},
        io,
        store,
        doctorRunner: async () => [{ id: 'node', status: 'pass', detail: 'ok', required: true }],
        runSession: mockRunSession,
      },
    );
    expect(code).toBe(0);
    expect(mockRunSession).toHaveBeenCalledTimes(1);
    expect(JSON.parse(out.join('\n')).runId).toBe('ng-20261222-100000-abcdef');

    // --detach spawns detached child with --internal-child --run-id <id>
    const detachIo = captureIo();
    const mockDetach = vi.fn().mockResolvedValue(ok({ pid: 43210 }));
    const detachCode = await runStartCommand(
      { detach: true, unattended: true, json: true },
      {
        cwd: dir,
        env: {},
        io: detachIo.io,
        store,
        doctorRunner: async () => [{ id: 'node', status: 'pass', detail: 'ok', required: true }],
        runSession: mockRunSession,
        spawnDetached: mockDetach,
      },
    );
    expect(detachCode).toBe(0);
    expect(mockDetach).toHaveBeenCalledTimes(1);
    const detachOpts = mockDetach.mock.calls[0]?.[0];
    expect(detachOpts.args).toContain('run');
    expect(detachOpts.args).not.toContain('--detach');
    expect(JSON.parse(detachIo.out.join('\n')).pid).toBe(43210);
  });

  it('F16 (Comment 12): pr_monitoring fails session and exits 1 when getRepository or monitor.poll returns GITHUB_UNAVAILABLE', async () => {
    const dir = createTempDir('ng-cli-prmon-fail-');
    await initTempGitRepo(dir);
    await runCli(['init', '--repo', '.'], { cwd: dir });
    const cfgPath = join(dir, 'nightguard.config.json');
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    cfg.repository.defaultBranchOverride = 'main';
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');

    // Case 1: getRepository returns GITHUB_UNAVAILABLE -> exit 1, session failed
    const io1 = captureIo();
    const ghFailRepo = {
      getRepository: vi
        .fn()
        .mockResolvedValue(
          fail(makeError('GITHUB_UNAVAILABLE', 'GitHub 503', 'integrations/github', 'getRepository')),
        ),
    } as unknown as GitHubAdapter;

    const code1 = await runStartCommand(
      { workflows: 'pr_monitoring', json: true },
      {
        cwd: dir,
        env: { GITHUB_TOKEN: 'ghp_test1234567890abcdefghij' },
        io: io1.io,
        doctorRunner: async () => [{ id: 'github.auth', status: 'pass', detail: 'ok', required: true }],
        githubAdapterFactory: () => ghFailRepo,
      },
    );
    expect(code1).toBe(1);
    const runId1 = JSON.parse(io1.out[0]!).runId as string;
    const state1 = JSON.parse(readFileSync(join(dir, 'runs', runId1, 'state.json'), 'utf8')) as RunState;
    expect(state1.session.state).toBe('failed');
    expect(readFileSync(join(dir, 'runs', runId1, 'events.jsonl'), 'utf8')).toContain(
      'session.failed_to_start',
    );

    // Case 2: monitor.poll (listPullRequests) returns GITHUB_UNAVAILABLE -> exit 1, session failed
    const io2 = captureIo();
    const ghFailPoll = {
      getRepository: vi.fn().mockResolvedValue(
        ok({
          owner: 'acme',
          name: 'demo',
          fullName: 'acme/demo',
          defaultBranch: 'main',
          private: false,
          htmlUrl: 'https://github.com/acme/demo',
        }),
      ),
      listPullRequests: vi
        .fn()
        .mockResolvedValue(
          fail(makeError('GITHUB_UNAVAILABLE', 'GitHub 502', 'integrations/github', 'listPullRequests')),
        ),
    } as unknown as GitHubAdapter;

    const code2 = await runStartCommand(
      { workflows: 'pr_monitoring', json: true },
      {
        cwd: dir,
        env: { GITHUB_TOKEN: 'ghp_test1234567890abcdefghij' },
        io: io2.io,
        doctorRunner: async () => [{ id: 'github.auth', status: 'pass', detail: 'ok', required: true }],
        githubAdapterFactory: () => ghFailPoll,
      },
    );
    expect(code2).toBe(1);
    const runId2 = JSON.parse(io2.out[0]!).runId as string;
    const state2 = JSON.parse(readFileSync(join(dir, 'runs', runId2, 'state.json'), 'utf8')) as RunState;
    expect(state2.session.state).toBe('failed');
    expect(readFileSync(join(dir, 'runs', runId2, 'events.jsonl'), 'utf8')).toContain('pr.failed');
  });

  it('F91-F94 & stop: status, logs, resume (truthful + C22/C24), report, stop cover exit codes 0, 1, 2, 4, 5', async () => {
    const dir = createTempDir('ng-cli-ops-');
    const runsDir = join(dir, 'runs');
    const runId = 'ng-20261222-013005-a1b2c3';
    const runDir = writeSampleRun(runsDir, runId, { state: 'interrupted', endedAt: undefined });

    // Status matches PR #2 shared RunProgress shape
    const statusOk = await runCli(['status', '--run-id', runId, '--json'], { cwd: dir });
    expect(statusOk.exitCode).toBe(0);
    const statusData = JSON.parse(statusOk.stdout);
    expect(statusData.runId).toBe(runId);
    expect(statusData.state).toBe('interrupted');
    expect(Object.keys(statusData).sort()).toEqual([
      'activeTaskIds',
      'agents',
      'counts',
      'runId',
      'stale',
      'state',
    ]);

    expect((await runCli(['status', '--run-id', 'ng-does-not-exist'], { cwd: dir })).exitCode).toBe(4);

    // Logs filtered by level=error and task
    const logsOk = await runCli(
      ['logs', '--run-id', runId, '--level', 'error', '--task', 't-1111111111111111'],
      { cwd: dir },
    );
    expect(logsOk.exitCode).toBe(0);
    expect(logsOk.stdout).toContain('TIRION_TIMEOUT');
    expect(logsOk.stdout).not.toContain('session.started');
    expect((await runCli(['logs', '--run-id', 'ng-missing'], { cwd: dir })).exitCode).toBe(4);

    // Resume missing --run-id -> exit 2
    expect((await runCli(['resume'], { cwd: dir })).exitCode).toBe(2);

    // Resume --detach -> explicit exit 2 (C24, never silently foreground)
    expect((await runCli(['resume', '--run-id', runId, '--detach'], { cwd: dir })).exitCode).toBe(2);

    // Real resume without composed resumeSession -> explicit exit 2 (never fake exit 0)
    expect((await runCli(['resume', '--run-id', runId], { cwd: dir })).exitCode).toBe(2);

    // Resume --dry-run prints RecoveryRecord and exits 0
    const resumeDry = await runCli(['resume', '--run-id', runId, '--dry-run', '--json'], { cwd: dir });
    expect(resumeDry.exitCode).toBe(0);
    expect(JSON.parse(resumeDry.stdout).recovery.toResume).toHaveLength(1);

    // Resume with composed resumeSession delegates cleanly (C22) without double-applying
    const resIo = captureIo();
    const store = new MemoryStateStore();
    const mockResumeSession = vi.fn().mockImplementation(async (input) => {
      input.onPlanned?.({
        runId,
        recoveredAt: new Date().toISOString(),
        fromCheckpointSeq: 1,
        completed: [],
        toResume: [{ taskId: 't-1111111111111111', action: 'restart_stage' }],
        needsHuman: [],
        outcome: 'recovered',
      });
      return { runId, state: 'completed', reason: 'resumed', completed: 1, failed: 0, exitCode: 0 };
    });
    const resCode = await runResumeCommand(
      { runId, json: true },
      { cwd: dir, env: {}, io: resIo.io, store, resumeSession: mockResumeSession },
    );
    expect(resCode).toBe(0);
    expect(mockResumeSession).toHaveBeenCalledTimes(1);

    // Report all formats (exit 0) + unwritable out dir (exit 1)
    const repOk = await runCli(['report', '--run-id', runId, '--format', 'all', '--json'], { cwd: dir });
    expect(repOk.exitCode).toBe(0);
    expect(existsSync(join(runDir, 'report.md'))).toBe(true);
    expect(existsSync(join(runDir, 'report.json'))).toBe(true);
    expect(existsSync(join(runDir, 'report.html'))).toBe(true);

    const blockerFile = join(dir, 'not-a-directory');
    writeFileSync(blockerFile, 'file', 'utf8');
    expect((await runCli(['report', '--run-id', runId, '--out', blockerFile], { cwd: dir })).exitCode).toBe(
      1,
    );

    // Stop on completed run writes STOP file and exits 0
    const completedRunId = 'ng-20261222-020000-ffffff';
    const completedDir = writeSampleRun(runsDir, completedRunId, { state: 'completed' });
    expect((await runCli(['stop', '--run-id', completedRunId], { cwd: dir })).exitCode).toBe(0);
    expect(existsSync(join(completedDir, 'STOP'))).toBe(true);

    // Corrupt state.json -> exit 5 on status, resume, and report
    const corruptId = 'ng-20261222-030000-badbad';
    const corruptDir = join(runsDir, corruptId);
    mkdirSync(corruptDir, { recursive: true });
    writeFileSync(join(corruptDir, 'state.json'), '{ corrupt json', 'utf8');

    expect((await runCli(['status', '--run-id', corruptId], { cwd: dir })).exitCode).toBe(5);
    expect((await runCli(['resume', '--run-id', corruptId, '--dry-run'], { cwd: dir })).exitCode).toBe(5);
    expect((await runCli(['report', '--run-id', corruptId], { cwd: dir })).exitCode).toBe(5);
  });
});
