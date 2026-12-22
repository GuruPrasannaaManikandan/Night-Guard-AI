/** Stages with small stand-ins: what happens at the edges that a whole run rarely hits. */
import { describe, expect, it } from 'vitest';
import { buildToolset } from '../../src/agents/tools.js';
import type { ToolServices } from '../../src/agents/tools.js';
import { withScope } from '../../src/agents/scope.js';
import { PublishStage, RepairStage } from '../../src/core/workflows/techDebtWorkflow.js';
import { ok } from '../../src/core/errors.js';
import { RUN_ID } from '../fakes/fixtures.js';

const ws = { path: '/w', branch: 'nightguard/x', baseSha: 'a', createdAt: '' };
const task = { taskId: 't-1', workspace: ws } as never;

describe('RepairStage: a stop request while Tirion is being started', () => {
  const stage = (abortAt: 'prepare' | 'start') => {
    const stop = new AbortController();
    const calls: string[] = [];
    const runtime = {
      startSubagent: async () => {
        calls.push('start');
        if (abortAt === 'start') stop.abort();
        return 's1';
      },
      cancelSubagent: async () => void calls.push('cancel'),
      waitSubagent: async () => ({
        sessionId: 's1',
        status: 'cancelled',
        exitCode: 130,
        stdout: '',
        stderr: '',
      }),
    };
    const repair = {
      prepare: async () => {
        if (abortAt === 'prepare') stop.abort();
        return ok({ prompt: {}, invocation: {} });
      },
      complete: async () => ({ status: 'cancelled' }),
    };
    const run = new RepairStage(
      runtime as never,
      {
        workspaces: { reset: async () => undefined } as never,
        repair: repair as never,
        tirion: { buildArgs: () => ({ command: 'tirion', args: [], stdin: '' }) } as never,
      },
      { tirionTimeoutSec: 1, secretEnv: [] },
    ).run({ task, plan: {} as never, baseSha: 'a' }, {
      runId: RUN_ID,
      attempt: 1,
      signal: stop.signal,
    } as never);
    return { run, calls };
  };

  it('before the start: Tirion does not start', async () => {
    const { run, calls } = stage('prepare');
    expect(await run).toMatchObject({ ok: false, error: { code: 'TIRION_INTERRUPTED' } });
    expect(calls).toEqual([]);
  });
  it('during the start: Tirion is cancelled, although the abort event is over', async () => {
    const { run, calls } = stage('start');
    await run;
    expect(calls).toEqual(['start', 'cancel']);
  });
});

it('PublishStage: a local-only repair that was committed before a crash is not a failure on resume', async () => {
  const workspaces = {
    exists: async () => false,
    commit: async () => {
      throw new Error('the worktree is gone');
    },
  };
  const stage = new PublishStage({ workspaces, prs: {} } as never, { createPullRequests: false });
  const input = { task, workspace: ws, verification: { revision: 'r' }, commitMessage: 'm' };
  expect(await stage.run(input as never, { runId: RUN_ID } as never)).toEqual(ok(null));
});

it('run_verification: a model that calls it twice, also at once, gets one verification', async () => {
  let runs = 0;
  const verification = {
    verify: async () => {
      runs++;
      await new Promise((r) => setTimeout(r, 20));
      return { decision: 'accepted', reasons: [] };
    },
  };
  const tool = buildToolset({ verification } as unknown as ToolServices).verifier[0];
  const scope = { runId: RUN_ID, workItemId: 't-1', executionId: 'x', inputs: { execution: {} } };
  await withScope(scope as never, async () => {
    await Promise.all([tool?.execute({}), tool?.execute({})]);
    expect(await tool?.execute({})).toMatchObject({ ok: true, decision: 'accepted' });
  });
  expect(runs).toBe(1);
});
