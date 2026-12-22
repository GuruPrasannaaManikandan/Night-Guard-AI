/**
 * The verification modules against the way real tools behave: programs that are `.cmd` files on Windows,
 * process trees that hang, a scanner that writes into the checkout, targets with dependencies, and the
 * leftovers of earlier runs. Real git repositories, worktrees and processes; no network.
 */
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BranchInfo } from '../../src/contracts/repository.js';
import type { Task } from '../../src/contracts/tasks.js';
import type { Workspace } from '../../src/contracts/workspace.js';
import { FileIdempotencyLedger } from '../../src/persistence/IdempotencyLedger.js';
import type { CommandRunner } from '../../src/verification/CommandRunner.js';
import { NodeCommandRunner, parseCommand } from '../../src/verification/CommandRunner.js';
import { SonarAnalysis } from '../../src/verification/SonarAnalysis.js';
import { WorkspaceManager } from '../../src/workspace/WorkspaceManager.js';
import { task } from '../fakes/fixtures.js';
import { testGit, tmpDir } from '../helpers/deeraj.js';

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (ok: () => boolean, ms = 5_000) => {
  for (const end = Date.now() + ms; !ok() && Date.now() < end;) await new Promise((r) => setTimeout(r, 50));
  return ok();
};

function target(files: Record<string, string> = { 'a.ts': 'let x = 1;\n' }) {
  const root = tmpDir('ng-real-');
  const dir = join(root, 'repo');
  mkdirSync(dir);
  const g = (...a: string[]) =>
    execFileSync('git', a, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  g('init', '-q', '-b', 'main');
  for (const [k, v] of Object.entries({ 'user.email': 't@t', 'user.name': 't', 'core.autocrlf': 'false' }))
    g('config', k, v);
  for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), text);
  g('add', '-A');
  g('commit', '-qm', 'init');
  const manager = (ledger = join(root, 'ledger.json')) =>
    new WorkspaceManager({
      targetRepo: dir,
      worktreesDir: join(root, 'worktrees'),
      defaultBranch: 'main',
      git: testGit,
      ledger: new FileIdempotencyLedger(ledger),
    });
  return { root, dir, g, sha: g('rev-parse', 'HEAD'), manager };
}
const created = async (m: WorkspaceManager, t: Task, sha: string): Promise<Workspace> => {
  const r = await m.create(t, sha);
  if (!r.ok) throw new Error(r.error.message);
  return r.value;
};
const branches = (sha: string): BranchInfo => ({
  current: 'main',
  detached: false,
  headSha: sha,
  defaultBranch: 'main',
  defaultBranchSha: sha,
  protectedBranches: ['main'],
  localBranches: ['main'],
  repairBranches: [],
  source: 'origin_head',
});

describe('CommandRunner with real programs', () => {
  const run = (argv: string[], o: { timeoutSec?: number; signal?: AbortSignal; cwd?: string } = {}) => {
    const logDir = tmpDir('ng-cmd-');
    return new NodeCommandRunner(undefined, 500).run(
      { id: 'c', argv, cwd: o.cwd ?? logDir, timeoutSec: o.timeoutSec ?? 60, logDir },
      o.signal,
    );
  };

  it.each(['npm --version', 'npx --version', 'node --version'])('runs "%s"', async (command) => {
    const r = await run(parseCommand(command));
    expect({ exit: r.exitCode, out: readFileSync(r.stdoutPath, 'utf8') }).toEqual({
      exit: 0,
      out: expect.stringMatching(/^v?\d+\.\d+\.\d+\s*$/) as string,
    });
  });

  it('hands arguments to an npm script unchanged, spaces and shell characters included', async () => {
    const cwd = tmpDir('ng args ');
    writeFileSync(join(cwd, 'print.cjs'), 'console.log(JSON.stringify(process.argv.slice(2)))\n');
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ scripts: { p: 'node print.cjs' } }));
    const args = ['two words', '-Dkey=C:\\a b\\c', 'x&y', '100%'];
    const r = await run(['npm', 'run', '--silent', 'p', '--', ...args], { cwd });
    expect(JSON.parse(readFileSync(r.stdoutPath, 'utf8'))).toEqual(args);
  });

  it('reports a program that does not exist', async () => {
    const r = await run(['nightguard-no-such-program']);
    expect(r).toMatchObject({ exitCode: null, timedOut: false });
    expect(readFileSync(r.stderrPath, 'utf8')).toContain('ENOENT');
  });

  /** `npm run` → shell → node → grandchild: the grandchild is what a hanging test suite looks like. */
  function hangingScript() {
    const cwd = tmpDir('ng-hang-');
    writeFileSync(
      join(cwd, 'hang.cjs'),
      "require('fs').writeFileSync('pid', String(process.pid)); setInterval(() => {}, 1000);\n",
    );
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ scripts: { hang: 'node hang.cjs' } }));
    return { cwd, pid: () => Number(readFileSync(join(cwd, 'pid'), 'utf8')) };
  }

  it('a timeout ends the whole process tree, not only npm', async () => {
    const h = hangingScript();
    const r = await run(['npm', 'run', 'hang'], { cwd: h.cwd, timeoutSec: 4 });
    expect(r).toMatchObject({ timedOut: true, exitCode: null });
    expect(await until(() => !alive(h.pid()))).toBe(true);
  }, 40_000);

  it('an abort ends the whole process tree; a command is not started after an abort', async () => {
    const h = hangingScript();
    const stop = new AbortController();
    const running = run(['npm', 'run', 'hang'], { cwd: h.cwd, signal: stop.signal });
    expect(await until(() => existsSync(join(h.cwd, 'pid')) && h.pid() > 0, 20_000)).toBe(true);
    stop.abort();
    expect(await running).toMatchObject({ timedOut: false, exitCode: null });
    expect(await until(() => !alive(h.pid()))).toBe(true);

    const never = tmpDir('ng-never-');
    const late = await run([process.execPath, '-e', "require('fs').writeFileSync('ran', '')"], {
      cwd: never,
      signal: stop.signal,
    });
    expect(late.exitCode).toBeNull();
    expect(existsSync(join(never, 'ran'))).toBe(false);
  }, 60_000);

  it('a background process left holding the output does not keep a finished command waiting', async () => {
    const code =
      "require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], " +
      "{ stdio: ['ignore', 'inherit', 'inherit'], detached: true }).unref(); console.log('done');";
    const started = Date.now();
    const r = await run([process.execPath, '-e', code], { timeoutSec: 60 });
    expect(r).toMatchObject({ exitCode: 0, timedOut: false });
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 40_000);
});

describe('SonarQube scan in a worktree', () => {
  /** Does what the scanner does: writes report-task.txt into its working directory. */
  const scanner = (failBranchScan = false): CommandRunner & { argv: string[][] } => {
    const argv: string[][] = [];
    return {
      argv,
      run: async (s) => {
        argv.push(s.argv);
        const dir =
          s.argv.find((a) => a.startsWith('-Dsonar.working.directory='))?.split('=')[1] ??
          join(s.cwd, '.scannerwork');
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'report-task.txt'), 'ceTaskId=T1\n');
        const failed = failBranchScan && s.argv.some((a) => a.startsWith('-Dsonar.branch.name='));
        return {
          command: s.argv.join(' '),
          cwd: s.cwd,
          exitCode: failed ? 1 : 0,
          durationMs: 1,
          stdoutPath: '',
          stderrPath: '',
          timedOut: false,
        };
      },
    };
  };
  const analysis = (runner: CommandRunner) =>
    new SonarAnalysis(
      runner,
      {
        getCeTask: async () => ({ ok: true, value: { status: 'SUCCESS', analysisId: 'AN' } }),
        getQualityGate: async () => ({ ok: true, value: { status: 'OK' } }),
      },
      {
        organization: 'o',
        projectKey: 'k',
        hostUrl: 'https://sonar.test',
        qualityGateTimeoutSec: 5,
        pollIntervalMs: 1,
        sonarToken: 't',
      },
    );

  it("the scanner's own files do not change the revision that is being verified", async () => {
    const t = target();
    const m = t.manager();
    const ws = await created(m, task('scan'), t.sha);
    writeFileSync(join(ws.path, 'a.ts'), 'const x = 1;\n');
    const before = await m.worktreeRevision(ws);
    const r = await analysis(scanner()).analyse(ws.path, ws.branch, before, join(t.root, 'logs'));
    expect(r.analysis).toMatchObject({ status: 'success', branch: ws.branch });
    expect(r.analysis.pullRequest).toBeUndefined();
    expect(await m.worktreeRevision(ws)).toBe(before);
    expect(await m.changedFiles(ws)).toEqual(['a.ts']);
  }, 30_000);

  it('a pull-request analysis says so, so the issue check looks at the pull request', async () => {
    const runner = scanner(true);
    const dir = tmpDir();
    const r = await analysis(runner).analyse(dir, 'nightguard/x', 'rev', join(dir, 'logs'), undefined, {
      key: '7',
      base: 'main',
    });
    expect(r.analysis).toMatchObject({ status: 'success', pullRequest: '7' });
    expect(runner.argv).toHaveLength(2);
  });
});

describe('WorkspaceManager over several runs', () => {
  it('commits only the content that was accepted', async () => {
    const t = target();
    const m = t.manager();
    const job = task('late', { state: 'accepted' });
    const ws = await created(m, job, t.sha);
    writeFileSync(join(ws.path, 'a.ts'), 'const x = 1;\n');
    const accepted = await m.worktreeRevision(ws);
    writeFileSync(join(ws.path, 'a.ts'), 'const x = 666;\n');
    await expect(m.commit(ws, job, 'm', accepted)).rejects.toThrow(/ISOLATION_FAILED/);
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ws.path, encoding: 'utf8' }).trim()).toBe(t.sha);

    writeFileSync(join(ws.path, 'a.ts'), 'const x = 1;\n');
    const commit = await m.commit(ws, job, 'm', accepted);
    expect(commit).not.toBe(t.sha);
    expect(await m.commit(ws, job, 'm', accepted)).toBe(commit); // again after a crash: same content, no new commit
  }, 30_000);

  it.skipIf(process.platform === 'win32')(
    'a file made executable by an install is not a change',
    async () => {
      const t = target({ 'a.ts': 'let x = 1;\n', 'cli.cjs': '#!/usr/bin/env node\n' });
      const m = t.manager();
      const job = task('mode', { state: 'accepted' });
      const ws = await created(m, job, t.sha);
      writeFileSync(join(ws.path, 'a.ts'), 'const x = 1;\n');
      const accepted = await m.worktreeRevision(ws);
      chmodSync(join(ws.path, 'cli.cjs'), 0o755);
      expect(await m.worktreeRevision(ws)).toBe(accepted);
      expect(await m.changedFiles(ws)).toEqual(['a.ts']);
      await m.commit(ws, job, 'm', accepted);
      expect(t.g('diff', '--name-only', t.sha, ws.branch)).toBe('a.ts');
    },
  );

  it('isolation holds when local main is behind origin/main, and fails when main moves', async () => {
    const t = target();
    const m = t.manager();
    const ws = await created(m, task('behind'), t.sha);
    writeFileSync(join(ws.path, 'a.ts'), 'const x = 1;\n');
    // BranchDetector reports the remote default branch, which is ahead of the local one here
    const remote = branches('f'.repeat(40));
    const isolation = await m.verifyIsolation(ws, remote, ['a.ts']);
    expect(isolation).toMatchObject({ verified: true });
    expect(isolation.defaultBranchShaBefore).toBe(isolation.defaultBranchShaAfter);
    t.g('commit', '-q', '--allow-empty', '-m', 'main moved');
    expect(await m.verifyIsolation(ws, remote, ['a.ts'])).toMatchObject({ verified: false });
  }, 30_000);

  it('replaces the worktree an earlier run left for the same task', async () => {
    const t = target();
    const first = await created(t.manager(), task('again'), t.sha);
    writeFileSync(join(first.path, 'a.ts'), 'rejected attempt\n');
    const next = { ...task('again'), runId: 'ng-20261223-013005-a1b2c3' };
    const second = await created(t.manager(join(t.root, 'next-ledger.json')), next, t.sha);
    expect(second).toMatchObject({ path: first.path, branch: expect.stringContaining(next.runId) as string });
    expect(readFileSync(join(second.path, 'a.ts'), 'utf8')).toBe('let x = 1;\n');
    expect(t.g('branch', '--list', first.branch)).not.toBe(''); // the earlier branch is kept
  }, 30_000);

  it('a repaired file with an accent in its name is inside the plan', async () => {
    const t = target({ 'café.ts': '1\n' });
    const m = t.manager();
    const ws = await created(m, task('accent'), t.sha);
    writeFileSync(join(ws.path, 'café.ts'), '2\n');
    expect(await m.changedFiles(ws)).toEqual(['café.ts']);
  }, 30_000);

  it('deletes installed packages that are links (junctions on Windows), and never what they point to', async () => {
    const t = target({ 'a.ts': '1\n', '.gitignore': 'node_modules\n' });
    const outside = join(t.root, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'keep.txt'), 'x');
    const link = (dir: string) => {
      mkdirSync(join(dir, 'node_modules'));
      symlinkSync(outside, join(dir, 'node_modules/pkg'), 'junction');
    };
    const m = t.manager();
    const ws = await created(m, task('links'), t.sha);
    link(ws.path);
    await m.reset(ws);
    expect(existsSync(join(ws.path, 'node_modules'))).toBe(false);
    link(ws.path);
    await m.remove(ws);
    expect(existsSync(ws.path)).toBe(false);
    const clean = await m.withCleanCheckout(t.sha, async (dir) => (link(dir), dir));
    expect(existsSync(clean)).toBe(false);
    expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('x');
  }, 30_000);

  it.skipIf(process.platform === 'win32')(
    'a reset puts file modes back: an install marks `bin` files as executable',
    async () => {
      const t = target({ 'cli.cjs': '#!/usr/bin/env node\n' });
      const m = t.manager();
      const ws = await created(m, task('modes'), t.sha);
      const bin = join(ws.path, 'cli.cjs');
      chmodSync(bin, 0o755);
      await m.reset(ws);
      expect(statSync(bin).mode & 0o111).toBe(0);
      expect(execFileSync('git', ['status', '--porcelain'], { cwd: ws.path, encoding: 'utf8' })).toBe('');
    },
    30_000,
  );

  it('takes over its own worktree when the process died before recording it', async () => {
    const t = target();
    const job = task('died');
    const first = await created(t.manager(), job, t.sha);
    const again = await created(t.manager(join(t.root, 'lost-ledger.json')), job, t.sha);
    expect(again).toMatchObject({ path: first.path, branch: first.branch, baseSha: t.sha });
  }, 30_000);

  it('still refuses a directory that is not one of its worktrees', async () => {
    const t = target();
    const job = task('foreign');
    const dir = join(t.root, 'worktrees', `sonar-${job.taskId.slice(2, 10)}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'mine.txt'), 'keep me');
    const r = await t.manager().create(job, t.sha);
    expect(!r.ok && r.error.code).toBe('ISOLATION_FAILED');
    expect(readFileSync(join(dir, 'mine.txt'), 'utf8')).toBe('keep me');
  }, 30_000);
});
