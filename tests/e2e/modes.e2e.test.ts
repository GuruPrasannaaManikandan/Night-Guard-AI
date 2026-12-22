/** The built CLI, other ways to run it. What is real and what is not: tests/e2e/world.ts. */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { World, fix } from './world.js';

let w: World;
afterEach(() => w?.close());

describe('nightguard run, other modes', () => {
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

  it('F14: without the long-lived pattern in SonarQube nothing is accepted, and the evidence says why', async () => {
    w = await World.create({ a: fix('a') }, { limits: { stopWhenIdle: true, maxAttempts: 1 } });
    w.longLived = /^(branch|release)-.*$/; // SonarQube's default
    const refused = await w.cli(['run']);
    expect(refused.code, refused.out).toBe(3);
    expect(refused.out).toContain('sonar.branches: no repair would be accepted');
    w.settingsHidden = true; // doctor can only warn then
    const r = await w.cli(['run']);
    expect(r.code, r.out).toBe(0);
    expect(w.task('a').state).toBe('failed');
    expect(w.pulls).toHaveLength(0);
    const { reasons, evidence } = w.verified('a', 1);
    expect(reasons).toEqual(['issue_resolution_inconclusive']);
    expect(evidence.issueResolution.evidence).toContain('nightguard-full/.*');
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
