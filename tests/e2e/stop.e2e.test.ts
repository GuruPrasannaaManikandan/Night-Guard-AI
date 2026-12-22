/** The built CLI, stopped and continued. What is real and what is not: tests/e2e/world.ts. */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { World, fix, until } from './world.js';
import type { Repair } from './world.js';

let w: World;
afterEach(() => w?.close());

describe('nightguard run --detach', () => {
  const hangsFirst = (f: string): Repair => ({ attempts: [{ hang: true }, fix(f)] });

  it('stop ends it in order; resume --detach continues it', async () => {
    w = await World.create({ a: hangsFirst('a') });
    expect((await w.cli(['run', '--detach'])).code).toBe(0);
    const id = w.runs()[0] as string;
    await until(() => w.task('a').state === 'running');
    const stopped = await w.cli(['stop']);
    expect(stopped.code, stopped.out).toBe(0);
    expect(w.state().session.state).toBe('stopped');
    expect(w.task('a').state).toBe('interrupted');

    // a mistake in the options is reported; the run stays as it is
    const bad = await w.cli(['resume', '--run-id', id, '--detach', '--config', 'missing.json']);
    expect(bad.code).toBe(3);

    const resumed = await w.cli(['resume', '--run-id', id, '--detach']);
    expect(resumed.code, resumed.out).toBe(0);
    await until(() => w.state().session.state === 'completed');
    expect(w.task('a').state).toBe('accepted');
    expect(w.pulls).toHaveLength(1);
    // the Tirion that was stopped is gone, or its worktree could not be removed on Windows
    expect(readdirSync(join(w.home, '.nightguard/worktrees'))).toEqual([]);
  }, 300_000);
});
