import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execa } from 'execa';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { STATE_SCHEMA_VERSION, type RunState } from '../../src/contracts/index.js';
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

  it('F90: run rejects --cron (P2, exit 2) and failed prerequisites (exit 3); the rest is in tests/e2e', async () => {
    const dir = createTempDir('ng-cli-run-');
    await initTempGitRepo(dir);
    await runCli(['init', '--repo', '.'], { cwd: dir });
    const cfgPath = join(dir, 'nightguard.config.json');
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    cfg.repository.defaultBranchOverride = 'main';
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');

    // Deferred --cron exits 2
    const cronRes = await runCli(['run', '--cron', '0 2 * * *'], { cwd: dir });
    expect(cronRes.exitCode).toBe(2);
    expect(cronRes.stderr).toContain('not implemented (P2)');

    // Failed prereqs (no tokens, not dry-run) exits 3 with NO state written
    const failPrereq = await runCli(['run'], { cwd: dir });
    expect(failPrereq.exitCode).toBe(3);
    expect(existsSync(join(dir, 'runs'))).toBe(false);
  });

  it('F91, F92, F93, F94 & stop: status, logs, resume, report, stop cover exit codes 0, 1, 2, 4, 5', async () => {
    const dir = createTempDir('ng-cli-ops-');
    const runsDir = join(dir, 'runs');
    const runId = 'ng-20261222-013005-a1b2c3';
    const baseSha = await initTempGitRepo(dir);
    await runCli(['init', '--repo', '.'], { cwd: dir });
    const cfgPath = join(dir, 'nightguard.config.json');
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    cfg.repository.defaultBranchOverride = 'main';
    cfg.github = { createPullRequests: false }; // else the plan asks GitHub for existing pull requests
    writeFileSync(cfgPath, JSON.stringify(cfg), 'utf8');
    const runDir = writeSampleRun(runsDir, runId, { state: 'interrupted', endedAt: undefined, baseSha });

    // Status valid (exit 0)
    const statusOk = await runCli(['status', '--run-id', runId, '--json'], { cwd: dir });
    expect(statusOk.exitCode).toBe(0);
    const statusData = JSON.parse(statusOk.stdout);
    expect(statusData.runId).toBe(runId);
    expect(statusData.state).toBe('interrupted');

    // Status unknown runId (exit 4)
    const statusMissing = await runCli(['status', '--run-id', 'ng-does-not-exist'], { cwd: dir });
    expect(statusMissing.exitCode).toBe(4);

    // Logs filtered by level=error and task (exit 0)
    const logsOk = await runCli(
      ['logs', '--run-id', runId, '--level', 'error', '--task', 't-1111111111111111'],
      { cwd: dir },
    );
    expect(logsOk.exitCode).toBe(0);
    expect(logsOk.stdout).toContain('TIRION_TIMEOUT');
    expect(logsOk.stdout).not.toContain('session.started');

    // Logs missing run (exit 4)
    const logsMissing = await runCli(['logs', '--run-id', 'ng-missing'], { cwd: dir });
    expect(logsMissing.exitCode).toBe(4);

    // Resume missing --run-id (exit 2)
    const resumeNoArg = await runCli(['resume'], { cwd: dir });
    expect(resumeNoArg.exitCode).toBe(2);

    // Resume --dry-run (exit 0)
    const resumeDry = await runCli(['resume', '--run-id', runId, '--dry-run', '--json'], { cwd: dir });
    expect(resumeDry.exitCode).toBe(0);
    const resumeData = JSON.parse(resumeDry.stdout);
    expect(resumeData.recovery.toResume).toHaveLength(1);

    // Report all formats (exit 0)
    const repOk = await runCli(['report', '--run-id', runId, '--format', 'all', '--json'], { cwd: dir });
    expect(repOk.exitCode).toBe(0);
    expect(existsSync(join(runDir, 'report.md'))).toBe(true);
    expect(existsSync(join(runDir, 'report.json'))).toBe(true);
    expect(existsSync(join(runDir, 'report.html'))).toBe(true);

    // Report to an invalid file-as-dir path -> REPORT_WRITE_FAILED (exit 1)
    const blockerFile = join(dir, 'not-a-directory');
    writeFileSync(blockerFile, 'file', 'utf8');
    const repWriteFail = await runCli(['report', '--run-id', runId, '--out', blockerFile], { cwd: dir });
    expect(repWriteFail.exitCode).toBe(1);

    // Stop on a completed run has nothing to do: exit 0, and no STOP file that a later resume would obey
    const completedRunId = 'ng-20261222-020000-ffffff';
    const completedDir = writeSampleRun(runsDir, completedRunId, { state: 'completed' });
    const stopOk = await runCli(['stop', '--run-id', completedRunId], { cwd: dir });
    expect(stopOk.exitCode).toBe(0);
    expect(existsSync(join(completedDir, 'STOP'))).toBe(false);

    // Corrupt state.json -> exit 5 on status, resume, and report
    const corruptId = 'ng-20261222-030000-badbad';
    const corruptDir = join(runsDir, corruptId);
    mkdirSync(corruptDir, { recursive: true });
    writeFileSync(join(corruptDir, 'state.json'), '{ corrupt json', 'utf8');

    expect((await runCli(['status', '--run-id', corruptId], { cwd: dir })).exitCode).toBe(5);
    expect((await runCli(['resume', '--run-id', corruptId, '--dry-run'], { cwd: dir })).exitCode).toBe(5);
    expect((await runCli(['report', '--run-id', corruptId], { cwd: dir })).exitCode).toBe(5);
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
