/**
 * Pull-the-plug, automated (F65, F67, F68; X-06, X-07): the real engine process is SIGKILLed while its second
 * task is in each critical state, then a new process recovers the same run. See engineChild.ts for what is real.
 */
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ExecutionEvent } from '../../src/contracts/events.js';
import type { RecoveryRecord, RunState } from '../../src/contracts/persistence.js';
import { checkRecovery } from '../../scripts/check-recovery.js';
import { taskIdOf } from '../../src/contracts/ids.js';
import { RUN_ID } from '../fakes/fixtures.js';
import { tmpDir } from '../helpers/deeraj.js';

const json = <T>(p: string): T => JSON.parse(readFileSync(p, 'utf8')) as T;

function setup() {
  const root = tmpDir('ng-engine-crash-');
  const repo = join(root, 'repo');
  const g = (...a: string[]) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
  mkdirSync(join(repo, 'src'), { recursive: true });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  for (const k of ['A', 'B', 'C']) writeFileSync(join(repo, 'src', `${k}.ts`), `export const ${k} = 1;\n`);
  writeFileSync(join(repo, 'check.cjs'), "console.log(' Tests  1 passed (1)');\n"); // build + test command
  g('add', '.');
  g('commit', '-qm', 'init');
  execFileSync('git', ['init', '-q', '--bare', join(root, 'origin.git')]);
  g('remote', 'add', 'origin', join(root, 'origin.git'));
  const sha = g('rev-parse', 'HEAD');
  writeFileSync(join(root, 'base-sha'), sha);
  return { root, g, sha, runDir: join(root, 'runs', RUN_ID) };
}

function child(root: string, ...args: string[]) {
  return new Promise<{ code: number | null; signal: string | null; err: string }>((resolve) => {
    const p = spawn(
      process.execPath,
      [
        '--experimental-transform-types',
        '--no-warnings',
        '--import',
        './tests/crash/register.mjs',
        'tests/crash/engineChild.ts',
        root,
        ...args,
      ],
      { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
    );
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    p.on('exit', (code, signal) => resolve({ code, signal, err }));
  });
}

// Opt-in: every case starts two full engine processes, which starves timing-sensitive tests running beside it.
//   NG_CRASH_ENGINE=1 corepack pnpm exec vitest run tests/crash/engine.crash.test.ts
const ENABLED = process.env.NG_CRASH_ENGINE === '1';
const CASES = [
  { at: 'assigned', stateAtKill: 'assigned', attempt: 1, action: 'restart_stage' },
  { at: 'running', stateAtKill: 'running', attempt: 2, action: 'restart_stage' },
  { at: 'verifying', stateAtKill: 'verifying', attempt: 2, action: 'restart_stage' },
  { at: 'accepted', stateAtKill: 'accepted', attempt: 1, action: 'reconcile_pr' },
  { at: 'pr-created', stateAtKill: 'accepted', attempt: 1, action: 'reconcile_pr' },
];

describe.skipIf(!ENABLED)('engine killed at a critical point, then resumed in a new process', () => {
  it.for(CASES)('killed at $at', { timeout: 300_000 }, async ({ at, stateAtKill, attempt, action }) => {
    const s = setup();
    const [A, B, C] = ['A', 'B', 'C'].map((k) =>
      taskIdOf('abcdef123456', 'sonar_issue', `sonar:${k}`, s.sha),
    ) as [string, string, string];
    const killed = await child(s.root, 'run', at);
    expect(killed.code, killed.err).not.toBe(9); // it really died, it did not finish
    expect(killed.code, killed.err).not.toBe(0);
    copyFileSync(join(s.runDir, 'state.json'), join(s.root, 'at-kill.json'));
    const before = json<RunState>(join(s.root, 'at-kill.json'));
    expect(before.tasks[B]!.state, killed.err).toBe(stateAtKill);
    expect(before.tasks[A]!.state).toBe('accepted');
    expect(before.tasks[C]!.state).toBe('queued');

    const resumed = await child(s.root, 'resume');
    expect(resumed.code, resumed.err).toBe(0);
    const { plan } = json<{ plan: RecoveryRecord }>(join(s.root, 'resume.json'));
    expect(plan.completed).toEqual([A]);
    expect(plan.toResume).toEqual([{ taskId: B, action }]);

    const after = json<RunState>(join(s.runDir, 'state.json'));
    expect(after.session.state).toBe('completed');
    expect(Object.keys(after.tasks).sort()).toEqual([A, B, C].sort()); // same ids, nothing re-created
    for (const id of [A, B, C]) {
      expect(after.tasks[id], id).toMatchObject({ state: 'accepted', attempt: id === B ? attempt : 1 });
      expect(after.tasks[id]!.pullRequest?.url).toMatch(/^https:\/\/github\.com\/o\/r\/pull\/\d$/);
    }

    // exactly one PR and one pushed branch per task; main untouched
    const heads = json<{ head: string }[]>(join(s.root, 'prs.json')).map((p) => p.head);
    expect(heads).toHaveLength(3);
    expect(new Set(heads).size).toBe(3);
    for (const h of heads) {
      expect(s.g('ls-remote', 'origin', `refs/heads/${h}`)).not.toBe('');
      expect(s.g('rev-list', '--count', `${s.sha}..${h}`)).toBe('1');
      const files = s.g('diff', '--name-only', s.sha, h).split('\n');
      expect(files).toHaveLength(1);
      expect(s.g('show', `${h}:${files[0]}`).match(/fixed/g)).toHaveLength(1); // reset before the retry
    }
    expect(s.g('rev-parse', 'main')).toBe(s.sha);

    const events = readFileSync(join(s.runDir, 'events.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as ExecutionEvent);
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1)); // no gap or duplicate seq
    const criteria = checkRecovery({ before, after, events, record: plan, reportRecovery: plan });
    expect(criteria.find((c) => c.id === 'a')).toMatchObject({ pass: true });
    if (at === 'running') expect(criteria.find((c) => c.id === 'b')).toMatchObject({ pass: true });
  });
});
