/** The built CLI, killed in the middle of a repair. What is real and what is not: tests/e2e/world.ts. */
import { afterEach, describe, expect, it } from 'vitest';
import { compareReportWithRunDir } from '../../scripts/compare-report.js';
import { World, fix, until } from './world.js';
import type { Repair } from './world.js';

let w: World;
afterEach(() => w?.close());

describe('nightguard run --detach', () => {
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
});
