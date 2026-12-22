/** The built CLI, from `run` to the morning report. What is real and what is not: tests/e2e/world.ts. */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { compareReportWithRunDir } from '../../scripts/compare-report.js';
import { validateLogFile } from '../../scripts/validate-logs.js';
import { SECRETS, World, build, until } from './world.js';
import type { Repair } from './world.js';

const fix = (f: string): Repair => ({ write: { [`src/${f}.ts`]: `export const ${f} = 1;\n` } });
/** Edits the file but leaves the issue in place. */
const useless = (f: string): Repair => ({
  write: { [`src/${f}.ts`]: `import x from "x";\n// tried\nexport const ${f} = 1;\n` },
});

let w: World;
beforeAll(build, 120_000);
afterEach(() => w?.close());

describe('nightguard run', () => {
  it('finds, repairs, verifies and publishes; what cannot be repaired is reported, not published', async () => {
    w = await World.create({ a: fix('a'), b: fix('b'), c: useless('c') });
    const before = w.git('rev-parse', 'main');
    const r = await w.cli(['run']);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/Run ng-\S+ started/);

    expect(w.state().session.state).toBe('completed');
    expect(w.task('a')).toMatchObject({ state: 'accepted', attempt: 1, pullRequest: { draft: true } });
    expect(w.task('b').state).toBe('accepted');
    expect(w.task('c')).toMatchObject({ state: 'failed', attempt: 2, stateReason: 'retries_exhausted' });

    // one draft pull request per accepted repair, with exactly the repaired file
    expect(w.pulls.map((p) => p.title).sort()).toEqual([
      'NightGuard: fix typescript:S1128 in src/a.ts',
      'NightGuard: fix typescript:S1128 in src/b.ts',
    ]);
    for (const p of w.pulls) {
      expect(p).toMatchObject({ draft: true, base: { ref: 'main' } });
      expect(p.body).toContain('<!-- nightguard:task=t-');
      expect(w.git('ls-remote', join(w.root, 'origin.git'), `refs/heads/${p.head.ref}`)).not.toBe('');
      expect(w.git('diff', '--name-only', before, p.head.ref)).toMatch(/^src\/[ab]\.ts$/);
    }
    // the target itself is untouched, and finished worktrees are gone
    expect(w.git('rev-parse', 'main')).toBe(before);
    expect(w.git('status', '--porcelain')).toBe('');
    expect(readdirSync(join(w.home, '.nightguard/worktrees'))).toHaveLength(1); // the rejected one is kept

    // the report is about the finished session, and agrees with the raw files
    const report = w.report();
    expect(report.session).toMatchObject({ state: 'completed', recoveries: 0 });
    expect(report.session.durationMs).toBeGreaterThan(0);
    expect(report.summary).toMatchObject({ accepted: 2, failed: 1, pullRequests: 2, repairAttempts: 4 });
    expect(report.repository.fullName).toBe('acme/target');
    expect(report.qualityGate.mainBranch.status).toBe('passed');
    expect(report.narrative?.text).toContain('A quiet night');
    expect(report.tasks.every((t) => t.verification)).toBe(true);
    expect(compareReportWithRunDir(w.runDir())).toEqual({ valid: true, mismatches: [] });
    expect(validateLogFile(join(w.runDir(), 'nightguard.jsonl')).issues).toEqual([]);

    // no credential in anything the run wrote
    for (const f of readdirSync(w.runDir(), { recursive: true, withFileTypes: true })) {
      if (!f.isFile()) continue;
      const text = readFileSync(join(f.parentPath, f.name), 'utf8');
      for (const secret of Object.values(SECRETS)) expect(text.includes(secret), f.name).toBe(false);
    }

    const [status, logs, again] = await Promise.all([
      w.cli(['status', '--json', '--history']),
      w.cli(['logs', '--task', w.task('a').taskId]),
      w.cli(['report', '--format', 'html']),
    ]);
    expect(JSON.parse(status.out)).toMatchObject({ state: 'completed', totalTasks: 3, stale: false });
    expect(logs.out).toContain('verify.decision decision=accepted');
    expect(again.code, again.out).toBe(0);
  }, 240_000);

  it('the next night: main has moved, the same issues get no second pull request', async () => {
    w = await World.create({ a: fix('a'), b: useless('b') });
    expect((await w.cli(['run'])).code).toBe(0);
    w.git('commit', '-q', '--allow-empty', '-m', 'work of the day');
    w.git('update-ref', 'refs/remotes/origin/main', 'main');
    const r = await w.cli(['run']);
    expect(r.code, r.out).toBe(0);
    expect(w.runs()).toHaveLength(2);
    expect(w.pulls).toHaveLength(1);
    expect(Object.values(w.state().tasks).map((t) => [t.issueId, t.state])).toEqual([['sonar:Kb', 'failed']]);
  }, 240_000);

  it('a pull request GitHub refuses is not a success: exit 1, and `resume` publishes it later', async () => {
    w = await World.create({ a: fix('a') });
    w.refusePulls = true;
    const r = await w.cli(['run']);
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain('without a pull request');
    expect(w.task('a')).toMatchObject({ state: 'accepted', lastError: { code: 'PR_CREATE_FAILED' } });
    w.refusePulls = false;
    const again = await w.cli(['resume', '--run-id', w.runs()[0] as string]);
    expect(again.code, again.out).toBe(0);
    expect(w.pulls).toHaveLength(1);
    expect(w.task('a').pullRequest?.number).toBe(1);
  }, 240_000);

  it('--dry-run plans with the real services and repairs nothing', async () => {
    w = await World.create({ a: fix('a') });
    const r = await w.cli(['run', '--dry-run'], { GITHUB_TOKEN: '', TIRION_CREDENTIALS_JSON: '' });
    expect(r.code, r.out).toBe(0);
    expect(w.task('a')).toMatchObject({ state: 'skipped', stateReason: 'dry_run' });
    expect(Object.keys(w.state().plans)).toHaveLength(1);
    expect(w.events().some((e) => e.type === 'tirion.started')).toBe(false);
    expect(w.pulls).toHaveLength(0);
  }, 120_000);

  it('works without GitHub: accepted repairs stay on local branches', async () => {
    w = await World.create({ a: fix('a') }, { github: { createPullRequests: false } });
    const r = await w.cli(['run'], { GITHUB_TOKEN: '' });
    expect(r.code, r.out).toBe(0);
    expect(w.task('a').state).toBe('accepted');
    expect(w.requests.some((q) => q.includes('/github'))).toBe(false);
    expect(w.git('branch', '--list', 'nightguard/*')).toContain('nightguard/');
  }, 120_000);

  it('PR monitoring and flaky tests run without Omega and are in the report', async () => {
    w = await World.create({ a: fix('a') });
    const pull = {
      state: 'open' as const,
      draft: false,
      base: { ref: 'main' },
      user: { login: 'dev' },
      body: '',
    };
    const at = '2026-12-21T10:00:00Z';
    w.pulls.push({
      ...pull,
      number: 1,
      title: 'Feature',
      head: { ref: 'feature', sha: 'a'.repeat(40) },
      html_url: 'https://github.com/acme/target/pull/1',
      created_at: at,
      updated_at: at,
    });
    w.checks = [{ id: 5, name: 'tests', status: 'completed', conclusion: 'failure' }];
    const r = await w.cli(['run', '--workflows', 'pr_monitoring,flaky_tests'], {
      SONAR_TOKEN: '',
      OPENAI_API_KEY: '',
    });
    expect(r.code, r.out).toBe(0);
    const report = w.report();
    expect(report.prSummaries).toMatchObject([
      { outcome: 'failed', diagnosis: { observedError: expect.stringContaining('TS2322') as string } },
    ]);
    expect(report.sections).toMatchObject({ pr_monitoring: 'available', flaky_tests: 'available' });
    expect(w.events().some((e) => e.type === 'pr.opened')).toBe(true);
    expect(w.requests.some((q) => q.includes('/v1/'))).toBe(false);
  }, 120_000);

  it('a missing prerequisite stops it before anything is written (exit 3)', async () => {
    w = await World.create({ a: fix('a') });
    const r = await w.cli(['run'], { SONAR_TOKEN: '' });
    expect(r.code).toBe(3);
    expect(r.out).toContain('sonar.auth: SONAR_TOKEN is not set');
    expect(existsSync(join(w.home, 'runs'))).toBe(false);
    expect((await w.cli(['doctor'])).code).toBe(0);
  }, 120_000);
});

describe('nightguard run --detach, stop, resume', () => {
  const hangsFirst = (f: string): Repair => ({ attempts: [{ hang: true }, fix(f)] });

  it('survives a kill in the middle of a repair: resume finishes, with one pull request per task', async () => {
    w = await World.create({ a: fix('a'), b: hangsFirst('b') });
    const started = await w.cli(['run', '--detach', '--unattended']);
    expect(started.code, started.out).toBe(0);
    const id = w.runs()[0] as string;
    await until(() => w.task('a').pullRequest !== undefined && w.task('b').state === 'running');

    // the repository is locked while the run is alive
    const second = await w.cli(['run']);
    expect(second.code, second.out).toBe(6);
    expect(w.runs()).toHaveLength(1);
    expect((await w.cli(['resume', '--run-id', id])).code).toBe(6);

    w.kill();
    await new Promise((r) => setTimeout(r, 1_000));
    const events = w.events().length;
    const plan = await w.cli(['resume', '--run-id', id, '--dry-run', '--json']);
    expect(JSON.parse(plan.out)).toMatchObject({ recovery: { toResume: [{ taskId: w.task('b').taskId }] } });
    expect(w.events()).toHaveLength(events); // planning changes nothing
    expect((await w.cli(['stop'])).code).toBe(1); // there is no process left to stop

    const resumed = await w.cli(['resume', '--run-id', id]);
    expect(resumed.code, resumed.out).toBe(0);
    expect(w.state().session.state).toBe('completed');
    expect(w.task('a')).toMatchObject({ state: 'accepted', attempt: 1 });
    expect(w.task('b')).toMatchObject({ state: 'accepted', attempt: 2 });
    expect(w.pulls).toHaveLength(2);
    expect(w.events().map((e) => e.seq)).toEqual(w.events().map((_, i) => i + 1));
    expect(w.report().recoveries).toHaveLength(1);
    expect(compareReportWithRunDir(w.runDir()).mismatches).toEqual([]);
  }, 300_000);

  it('stop ends it in order; resume --detach continues it and is not fooled by old events', async () => {
    w = await World.create({ a: hangsFirst('a') });
    expect((await w.cli(['run', '--detach'])).code).toBe(0);
    const id = w.runs()[0] as string;
    await until(() => w.task('a').state === 'running');
    const stopped = await w.cli(['stop']);
    expect(stopped.code, stopped.out).toBe(0);
    expect(w.state().session.state).toBe('stopped');
    expect(w.task('a').state).toBe('interrupted');

    // Omega cannot start: the earlier process's session.started must not count as success
    const bad = await w.cli(['resume', '--run-id', id, '--detach', '--config', 'missing.json']);
    expect(bad.code).toBe(3);

    const resumed = await w.cli(['resume', '--run-id', id, '--detach']);
    expect(resumed.code, resumed.out).toBe(0);
    await until(() => w.state().session.state === 'completed');
    expect(w.task('a').state).toBe('accepted');
    expect(w.pulls).toHaveLength(1);
  }, 300_000);
});
