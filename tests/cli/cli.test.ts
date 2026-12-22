import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execa } from 'execa';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ALL_DOCTOR_CHECK_IDS } from '../../src/cli/commands/doctor.js';
import { runStartCommand } from '../../src/cli/commands/run.js';
import { STATE_SCHEMA_VERSION, type RunState } from '../../src/contracts/index.js';
import { fail, makeError, ok } from '../../src/core/errors.js';
import type { GitHubAdapter } from '../../src/integrations/github/index.js';
import { ExecaGit } from '../../src/repository/git.js';
import build, { nodeArgs } from '../helpers/build.js';

const CLI_BIN = resolve(process.cwd(), 'dist', 'cli.js');
const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function runCli(args: string[], opts: { cwd: string; env?: Record<string, string | undefined> }) {
  return execa(process.execPath, [...nodeArgs(), CLI_BIN, ...args], {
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
  });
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

/** A configuration that needs no remote and does not ask GitHub for existing pull requests. */
function writeConfig(dir: string, extra: Record<string, unknown> = {}): void {
  const config = {
    repository: { path: '.', defaultBranchOverride: 'main' },
    github: { createPullRequests: false },
    ...extra,
  };
  writeFileSync(join(dir, 'nightguard.config.json'), JSON.stringify(config), 'utf8');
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
        eventId: 'ev1',
        seq: 1,
        ts: '2026-12-22T01:30:05.000Z',
        runId,
        type: 'session.started',
        agentId: 'scout',
        status: 'started',
        data: {},
      }),
      JSON.stringify({
        eventId: 'ev2',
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

beforeAll(build, 120_000);
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('F88-F95 — CLI end-to-end tests via node dist/cli.js', () => {
  it('F88 & F89: init creates files, refuses overwrite without --force (exit 3), config show masks secrets', async () => {
    const dir = createTempDir('ng-cli-init-');

    const first = await runCli(['init', '--repo', '../demo'], { cwd: dir });
    expect(first.exitCode).toBe(0);
    expect(existsSync(join(dir, 'nightguard.config.json'))).toBe(true);
    expect(existsSync(join(dir, '.env.example'))).toBe(true);
    expect(existsSync(join(dir, '.gitignore'))).toBe(true);
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toContain('.nightguard/');

    // Modify config slightly to verify untouched without --force
    const originalCfg = readFileSync(join(dir, 'nightguard.config.json'), 'utf8');
    const second = await runCli(['init'], { cwd: dir });
    expect(second.exitCode).toBe(3);
    expect(readFileSync(join(dir, 'nightguard.config.json'), 'utf8')).toBe(originalCfg);

    // --force overwrites and exits 0
    const forced = await runCli(['init', '--repo', '.', '--force'], { cwd: dir });
    expect(forced.exitCode).toBe(0);

    // config show masks secrets
    const cfgShow = await runCli(['config', 'show', '--json'], {
      cwd: dir,
      env: { GITHUB_TOKEN: 'ghp_1234567890abcdef1234' },
    });
    expect(cfgShow.exitCode).toBe(0);
    const parsed = JSON.parse(cfgShow.stdout);
    expect(parsed.secrets.GITHUB_TOKEN).toBe('ghp_****1234');
    expect(cfgShow.stdout).not.toContain('ghp_1234567890abcdef1234');
  });

  it('F95: doctor runs live checks and exits 0 for passing subset, 3 for missing prereqs', async () => {
    const dir = createTempDir('ng-cli-doc-');
    await initTempGitRepo(dir);
    await runCli(['init', '--repo', '.'], { cwd: dir });
    // Add defaultBranchOverride so repo check passes without remote
    const cfgPath = join(dir, 'nightguard.config.json');
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    cfg.repository.defaultBranchOverride = 'main';
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');

    const okRes = await runCli(['doctor', '--only', 'node,git,config,repo', '--json'], { cwd: dir });
    expect(okRes.exitCode).toBe(0);
    const okReport = JSON.parse(okRes.stdout);
    expect(okReport.ok).toBe(true);

    // Missing GITHUB_TOKEN should fail github.auth (exit 3)
    const failRes = await runCli(['doctor', '--only', 'github.auth', '--json'], { cwd: dir });
    expect(failRes.exitCode).toBe(3);
    const failReport = JSON.parse(failRes.stdout);
    expect(failReport.ok).toBe(false);
    expect(failReport.checks[0].status).toBe('fail');
  });

  it('F90: run rejects --cron (P2, exit 2)', async () => {
    const r = await runCli(['run', '--cron', '0 2 * * *'], { cwd: createTempDir('ng-cli-cron-') });
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toContain('not implemented (P2)');
  });

  it('F90: failed prerequisites stop a run before anything is written (exit 3)', async () => {
    const dir = createTempDir('ng-cli-run-');
    await initTempGitRepo(dir);
    writeConfig(dir, { github: { createPullRequests: true } });
    const r = await runCli(['run'], { cwd: dir });
    expect(r.exitCode).toBe(3);
    // in the order of the list, whichever check finishes first
    const failed = [...r.stderr.matchAll(/^ {2}([a-z.]+):/gm)].map((m) => m[1] as string);
    expect(failed).toEqual(ALL_DOCTOR_CHECK_IDS.filter((id) => failed.includes(id)));
    expect(failed).toContain('sonar.auth');
    expect(existsSync(join(dir, 'runs'))).toBe(false);
  });

  describe('commands on a stored run', () => {
    const runId = 'ng-20261222-013005-a1b2c3';
    const corruptId = 'ng-20261222-030000-badbad';
    let dir: string;
    let runsDir: string;
    let runDir: string;
    let baseSha: string;

    beforeEach(async () => {
      dir = createTempDir('ng-cli-ops-');
      runsDir = join(dir, 'runs');
      baseSha = await initTempGitRepo(dir);
      writeConfig(dir);
      runDir = writeSampleRun(runsDir, runId, { state: 'interrupted', endedAt: undefined, baseSha });
      mkdirSync(join(runsDir, corruptId), { recursive: true });
      writeFileSync(join(runsDir, corruptId, 'state.json'), '{ corrupt json', 'utf8');
    });

    it('F91: status shows the state (0), an unknown run (4) and a corrupt state (5)', async () => {
      const [found, missing, corrupt] = await Promise.all([
        runCli(['status', '--run-id', runId, '--json'], { cwd: dir }),
        runCli(['status', '--run-id', 'ng-does-not-exist'], { cwd: dir }),
        runCli(['status', '--run-id', corruptId], { cwd: dir }),
      ]);
      expect(found.exitCode).toBe(0);
      expect(JSON.parse(found.stdout)).toMatchObject({ runId, state: 'interrupted' });
      expect([missing.exitCode, corrupt.exitCode]).toEqual([4, 5]);
    });

    it('F92: logs filters by level and task (0) and knows an unknown run (4)', async () => {
      const [found, missing] = await Promise.all([
        runCli(['logs', '--run-id', runId, '--level', 'error', '--task', 't-1111111111111111'], { cwd: dir }),
        runCli(['logs', '--run-id', 'ng-missing'], { cwd: dir }),
      ]);
      expect(found.exitCode).toBe(0);
      expect(found.stdout).toContain('TIRION_TIMEOUT');
      expect(found.stdout).not.toContain('session.started');
      expect(missing.exitCode).toBe(4);
    });

    it('F93: resume needs --run-id (2), plans with --dry-run (0), refuses a corrupt state (5)', async () => {
      const [noId, plan, corrupt] = await Promise.all([
        runCli(['resume'], { cwd: dir }),
        runCli(['resume', '--run-id', runId, '--dry-run', '--json'], { cwd: dir }),
        runCli(['resume', '--run-id', corruptId, '--dry-run'], { cwd: dir }),
      ]);
      expect(noId.exitCode).toBe(2);
      expect(plan.exitCode, plan.stderr).toBe(0);
      expect(JSON.parse(plan.stdout).recovery.toResume).toHaveLength(1);
      expect(corrupt.exitCode).toBe(5);
    });

    it('F93: resume --dry-run refuses a run that is still working (6) and leaves it alone', async () => {
      const activeId = 'ng-20261222-040000-aaaaaa';
      const host = { hostname: 'test-host', pid: process.pid, platform: 'linux' as const, node: '24.15.0' };
      const active = writeSampleRun(runsDir, activeId, {
        state: 'running',
        endedAt: undefined,
        baseSha,
        host,
      });
      const before = readFileSync(join(active, 'state.json'), 'utf8');
      const r = await runCli(['resume', '--run-id', activeId, '--dry-run'], { cwd: dir });
      expect(r.exitCode, r.stderr).toBe(6);
      expect(r.stderr).toContain('RUN_LOCKED');
      expect(readFileSync(join(active, 'state.json'), 'utf8')).toBe(before);
    });

    it('F94: report writes every format (0), fails on a bad --out (1) and a corrupt state (5)', async () => {
      const blocker = join(dir, 'not-a-directory');
      writeFileSync(blocker, 'file', 'utf8');
      const [all, unwritable, corrupt] = await Promise.all([
        runCli(['report', '--run-id', runId, '--format', 'all', '--json'], { cwd: dir }),
        runCli(['report', '--run-id', runId, '--out', blocker], { cwd: dir }),
        runCli(['report', '--run-id', corruptId], { cwd: dir }),
      ]);
      expect(all.exitCode).toBe(0);
      for (const f of ['report.md', 'report.json', 'report.html'])
        expect(existsSync(join(runDir, f))).toBe(true);
      expect([unwritable.exitCode, corrupt.exitCode]).toEqual([1, 5]);
    });

    it('stop has nothing to do for a finished run: 0, and no STOP file that a later resume would obey', async () => {
      const completedId = 'ng-20261222-020000-ffffff';
      const completed = writeSampleRun(runsDir, completedId, { state: 'completed' });
      const r = await runCli(['stop', '--run-id', completedId], { cwd: dir });
      expect(r.exitCode).toBe(0);
      expect(existsSync(join(completed, 'STOP'))).toBe(false);
    });

    it('every command finds the runs where logging.runsDir says they are', async () => {
      writeConfig(dir, { logging: { runsDir: 'elsewhere' } });
      const id = 'ng-20261222-050000-bbbbbb';
      writeSampleRun(join(dir, 'elsewhere'), id, { state: 'completed' });
      const codes = await Promise.all(
        [
          ['status', '--run-id', id],
          ['logs', '--run-id', id],
          ['stop', '--run-id', id],
          ['report', '--run-id', id, '--format', 'json'],
        ].map(async (args) => (await runCli(args, { cwd: dir })).exitCode),
      );
      expect(codes).toEqual([0, 0, 0, 0]);
    });
  });

  it('F90: a --start-at without a time zone and an unknown default branch start nothing (exit 3)', async () => {
    const dir = createTempDir('ng-cli-start-');
    await initTempGitRepo(dir);
    writeConfig(dir, { repository: { path: '.' } }); // no remote and no override: the branch is unknown
    const [naive, noBranch] = await Promise.all([
      runCli(['run', '--start-at', '2099-01-01T00:00:00'], { cwd: dir }),
      runCli(['run', '--workflows', 'flaky_tests'], { cwd: dir }),
    ]);
    expect(naive.exitCode).toBe(3);
    expect(naive.stderr).toContain('CONFIG_INVALID');
    expect(noBranch.exitCode).toBe(3);
    expect(noBranch.stdout).not.toContain('started');
    expect(existsSync(join(dir, 'runs'))).toBe(false);
  });

  it('F16: when GitHub fails during PR monitoring the run fails with exit 1', async () => {
    const dir = createTempDir('ng-cli-prmon-');
    await initTempGitRepo(dir);
    writeConfig(dir);
    const unavailable = (op: string) => fail(makeError('GITHUB_UNAVAILABLE', 'GitHub 502', 'test', op));
    const github = {
      getRepository: async () =>
        ok({
          owner: 'acme',
          name: 'demo',
          fullName: 'acme/demo',
          defaultBranch: 'main',
          private: false,
          htmlUrl: 'https://github.com/acme/demo',
        }),
      listPullRequests: async () => unavailable('listPullRequests'),
    } as unknown as GitHubAdapter;
    const out: string[] = [];
    const code = await runStartCommand(
      { workflows: 'pr_monitoring', json: true },
      {
        cwd: dir,
        env: {},
        io: { stdout: (l) => out.push(l), stderr: (l) => out.push(l) },
        doctorRunner: async () => [],
        githubAdapterFactory: () => github,
      },
    );
    expect(code, out.join('\n')).toBe(1);
    const { runId } = JSON.parse(out[0]!) as { runId: string };
    const state = JSON.parse(readFileSync(join(dir, 'runs', runId, 'state.json'), 'utf8')) as RunState;
    expect(state.workflows.find((w) => w.kind === 'pr_monitoring')?.state).toBe('failed');
    expect(state.session.state).not.toBe('running');
  });

  it('finds the runs when the configuration is missing and NIGHTGUARD_RUNS_DIR is set but empty', async () => {
    const dir = createTempDir('ng-cli-env-');
    writeFileSync(join(dir, '.env'), 'NIGHTGUARD_RUNS_DIR=\n', 'utf8'); // as copied from .env.example
    const runId = 'ng-20261222-013005-a1b2c3';
    writeSampleRun(join(dir, 'runs'), runId);
    expect((await runCli(['status', '--run-id', runId], { cwd: dir })).exitCode).toBe(0);
    // resume needs the configuration: that is what is missing, not the run
    const resume = await runCli(['resume', '--run-id', runId], { cwd: dir });
    expect(resume.exitCode, resume.stderr).toBe(3);
    expect(resume.stderr).toContain('CONFIG_MISSING');
  });

  it('stop does not claim success for a run whose process is gone', async () => {
    const dir = createTempDir('ng-cli-gone-');
    const runId = 'ng-20261222-013005-a1b2c3';
    writeSampleRun(join(dir, 'runs'), runId, { state: 'running', endedAt: undefined });
    const r = await runCli(['stop', '--run-id', runId], { cwd: dir });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain(`nightguard resume --run-id ${runId}`);
  });
});
