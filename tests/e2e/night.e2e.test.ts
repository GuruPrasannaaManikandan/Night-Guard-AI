/** The built CLI, from `run` to the morning report. What is real and what is not: tests/e2e/world.ts. */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { compareReportWithRunDir } from '../../scripts/compare-report.js';
import { validateLogFile } from '../../scripts/validate-logs.js';
import { SECRETS, World, fix, useless } from './world.js';

let w: World;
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

    // F14: the repair branch gives the quality gate and hides the open issue of `c`; the second scan shows it
    const branches = (type: string) => w.scans.filter((s) => s.type === type).map((s) => s.branch);
    expect(branches('SHORT')).toHaveLength(4); // a, b and two attempts at c
    expect(branches('LONG')).toEqual(
      branches('SHORT').map((b) => b.replace('nightguard/', 'nightguard-full/')),
    );
    expect(w.verified('a', 1).evidence.issueResolution).toMatchObject({ resolved: 'yes' });
    expect(w.verified('a', 1).evidence.analysis.branch).toMatch(/^nightguard\//);
    expect(w.verified('c', 2)).toMatchObject({
      reasons: ['issue_not_resolved'],
      evidence: { qualityGate: { status: 'passed' }, issueResolution: { resolved: 'no' } },
    });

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
});
