import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { git, newWorld, proc } from './world.js';
import type { Hooks, World } from './world.js';

let w: World;
beforeEach(async () => {
  w = await newWorld();
});

/** Runs the engine in a real child process that dies at `at`, leaving files, worktree and lock behind. */
function crash(at: string, keys: string[], hooks: Pick<Hooks, 'dependsOn' | 'maxAttempts'> = {}) {
  return new Promise<void>((resolve, reject) => {
    execFile(
      process.execPath,
      [
        '--experimental-transform-types',
        '--import',
        new URL('../fixtures/register-ts.mjs', import.meta.url).href,
        'tests/integration/crashChild.ts',
        JSON.stringify({ world: w, keys, at, hooks }),
      ],
      { windowsHide: true },
      (err, _out, stderr) =>
        (err as { code?: unknown } | null)?.code === 99
          ? resolve()
          : reject(new Error(`child did not die at ${at}: ${String(err)} ${stderr.slice(-800)}`)),
    );
  });
}
const lockFiles = () => readdirSync(join(w.root, 'ng', 'locks'));

describe("orchestration on Deeraj's real modules", () => {
  it('normal run: every accepted task gets one pushed, verified PR (defect 1)', async () => {
    const p = proc(['A', 'B']);
    expect(await p.start()).toMatchObject({ state: 'completed', exitCode: 0 });
    for (const k of ['A', 'B']) {
      const t = p.state().by(k);
      expect(t.state, JSON.stringify(t.lastError)).toBe('accepted');
      expect(t.pullRequest, t.lastError?.message).toBeDefined();
      expect(await git(join(w.root, 'origin.git'), 'show', `${t.workspace?.branch}:src/${k}.ts`)).toBe(
        'fixed',
      );
    }
    expect(w.prs).toHaveLength(2);
  }, 60_000);

  it('killed after `accepted`, before the PR: resume publishes once, a second resume adds none (defect 1)', async () => {
    await crash('commit', ['A']);
    const p = proc(['A']);
    expect(p.state().by('A').state).toBe('accepted');
    expect(lockFiles()).toHaveLength(1); // the dead process's lock
    expect(await p.resume()).toMatchObject({ state: 'completed', exitCode: 0 });
    const a = p.state().by('A');
    expect(a.pullRequest, a.lastError?.message).toMatchObject({ number: 1 });
    expect(a.attempt).toBe(1);
    expect(await proc(['A']).resume()).toMatchObject({ state: 'completed' });
    expect(w.prs).toHaveLength(1);
    expect(lockFiles()).toEqual([]);
  }, 60_000);

  it('killed during the last attempt: recovery fails the task, its dependent is skipped (defect 2)', async () => {
    const hooks = { dependsOn: { B: 'A' }, maxAttempts: 1 };
    await crash('repair', ['A', 'B', 'C'], hooks);
    const p = proc(['A', 'B', 'C'], hooks);
    expect(p.state().by('A').state).toBe('running');
    expect(await p.resume()).toMatchObject({ state: 'completed', reason: 'idle' });
    const s = p.state();
    expect([s.by('A').state, s.by('B').state, s.by('B').stateReason, s.by('C').state]).toEqual([
      'failed',
      'skipped',
      'DEPENDENCY_FAILED',
      'accepted',
    ]);
  }, 60_000);

  it('killed during the first discovery: resume discovers again and does the work (defect 3)', async () => {
    await crash('discover', ['A']);
    const p = proc(['A']);
    const cycles = () => Object.values(p.state().discoveries).map((d) => d.state);
    expect(cycles()).toEqual(['running']);
    expect(await p.resume()).toMatchObject({ state: 'completed' });
    expect(cycles()).toEqual(['interrupted', 'completed']);
    expect(p.state().by('A').state).toBe('accepted');
  }, 60_000);

  it('killed during a repair and during a verification: resume finishes the task', async () => {
    for (const at of ['repair', 'verify']) {
      w = await newWorld();
      await crash(at, ['A']);
      const p = proc(['A']);
      expect(await p.resume()).toMatchObject({ state: 'completed' });
      expect(p.state().by('A'), p.state().by('A').lastError?.message).toMatchObject({
        state: 'accepted',
        attempt: 2,
      });
    }
  }, 60_000);

  it.each(['unreadable', 'other execution'])(
    'stored result is %s: no PR, and the task says why (defects 8, 9)',
    async (how) => {
      await crash('commit', ['A']);
      const p = proc(['A']);
      const dir = join(p.runDir, 'verification');
      const id = p.state().by('A').lastExecutionId as string;
      const written = readdirSync(dir).filter((d) => existsSync(join(dir, d, 'result.json')));
      const good = JSON.parse(readFileSync(join(dir, written[0] as string, 'result.json'), 'utf8')) as object;
      mkdirSync(join(dir, id), { recursive: true });
      writeFileSync(
        join(dir, id, 'result.json'),
        how === 'unreadable' ? '{"decision":' : JSON.stringify({ ...good, executionId: `${id}-other` }),
      );
      await p.resume();
      expect(w.prs).toHaveLength(0);
      expect(p.state().by('A').lastError?.code).toBe('PR_CREATE_FAILED');
      expect(p.state().by('A').lastError?.message).toMatch(
        how === 'unreadable' ? /no VerificationResult is stored/ : /not the accepted result/,
      );
    },
    60_000,
  );

  it('the real apply() fails (broken worktree): session failed, exit 5, lock released, nothing active', async () => {
    await crash('verify', ['A']);
    const p = proc(['A']);
    const ws = p.state().by('A').workspace;
    expect(ws).toBeDefined();
    const dotGit = join(ws?.path as string, '.git');
    rmSync(dotGit, { force: true }); // hidden on Windows: it cannot be opened for writing
    writeFileSync(dotGit, 'gitdir: /nowhere\n');
    expect(await p.resume()).toMatchObject({
      state: 'failed',
      exitCode: 5,
      error: { code: 'RECOVERY_UNSAFE' },
    });
    expect(p.state().session.state).toBe('failed');
    expect(p.state().by('A').state).not.toMatch(/assigned|running|verifying/);
    expect(lockFiles()).toEqual([]);
  }, 60_000);
});
