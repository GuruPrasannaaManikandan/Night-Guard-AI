/** The built CLI, over several runs. What is real and what is not: tests/e2e/world.ts. */
import { afterEach, describe, expect, it } from 'vitest';
import { World, fix, useless } from './world.js';

let w: World;
afterEach(() => w?.close());

describe('nightguard run, again', () => {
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
});
