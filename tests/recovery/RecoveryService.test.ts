import { promises as fs } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { RecoveryRecord } from '../../src/contracts/persistence.js';
import type { Task, TaskState } from '../../src/contracts/tasks.js';
import type { PullRequestRecord } from '../../src/contracts/verification.js';
import { CheckpointService } from '../../src/core/checkpoints/CheckpointService.js';
import { FileStateStore } from '../../src/persistence/FileStateStore.js';
import { DefaultRecoveryService } from '../../src/recovery/RecoveryService.js';
import { DefaultRetryPolicy } from '../../src/recovery/RetryPolicy.js';
import { ngError } from '../../src/contracts/common.js';
import { passingEvidence, RUN, session, task, tmpDir } from '../helpers/fixtures.js';

const ws = (b: string) => ({ path: `/wt/${b}`, branch: `nightguard/${RUN}/${b}`, baseSha: 'a'.repeat(40), createdAt: 'z' });

async function setup(tasks: Task[], opts: { prs?: Record<string, PullRequestRecord>; patchMatches?: boolean; accepted?: string[] } = {}) {
  const dir = tmpDir();
  const store = new FileStateStore({ runsDir: dir });
  const checkpoints = new CheckpointService(store);
  await store.createRun(session());
  await store.update(RUN, (s) => {
    for (const t of tasks) s.tasks[t.taskId] = t;
    s.verifications = Object.fromEntries((opts.accepted ?? []).map((x) => [x, { taskId: 't', executionId: x, revision: 'r', decision: 'accepted', reasons: [], evidence: passingEvidence(), decidedAt: 'z' }]));
  });
  await checkpoints.write(RUN, 'run_started');
  const resets: string[] = [];
  const resumed: RecoveryRecord[] = [];
  const svc = new DefaultRecoveryService({
    store, checkpoints,
    workspace: { exists: async () => true, reset: async (w) => { resets.push(w.branch); }, patchMatches: async () => opts.patchMatches ?? false },
    findPullRequestByHead: async (b) => opts.prs?.[b] ?? null,
    transition: async (runId, taskId, to: TaskState, o) => {
      const prev = (await store.load(runId));
      const from = prev.ok ? prev.value.tasks[taskId]!.state : undefined;
      await store.update(runId, (s) => { Object.assign(s.tasks[taskId]!, o.patch ?? {}, { state: to, stateReason: o.reason }); });
      await store.appendEvent({ runId, type: 'task.state_changed', taskId, data: { from, to, reason: o.reason } });
    },
    resume: async (_r, rec) => { resumed.push(rec); },
  });
  const fresh = new FileStateStore({ runsDir: dir }); // "new process"
  return { dir, store: fresh, svc, resets, resumed };
}

describe('RecoveryService (F65, F67, F68)', () => {
  it('pull-the-plug: completed kept, assigned/running/verifying classified per table', async () => {
    const acc1 = task('accepted', { pullRequest: { number: 1, url: 'u', head: 'h', base: 'main', draft: true, createdAt: 'z', reused: false } });
    const failed = task('failed', { stateReason: 'x' });
    const assigned = task('assigned', { stage: 'repair' });
    const running = task('running', { stage: 'repair', workspace: ws('run') });
    const verifyOk = task('verifying', { stage: 'verify', workspace: ws('ver') });
    const queued = task('queued');
    const { svc, resets, resumed, store } = await setup([acc1, failed, assigned, running, verifyOk, queued], { patchMatches: true });
    const r = await svc.plan(RUN);
    if (!r.ok) throw new Error(r.error.message);
    const rec = r.value;
    expect(rec.fromCheckpointSeq).toBe(1);
    expect(rec.completed.sort()).toEqual([acc1.taskId, failed.taskId].sort());
    expect(rec.toResume).toEqual(expect.arrayContaining([
      { taskId: assigned.taskId, action: 'restart_stage' },
      { taskId: running.taskId, action: 'restart_stage' },
      { taskId: verifyOk.taskId, action: 'rerun_verification' },
    ]));
    expect(rec.toResume.find((x) => x.taskId === queued.taskId)).toBeUndefined();
    expect(resets).toEqual([running.workspace!.branch]);
    const st = await store.load(RUN);
    if (!st.ok) throw new Error();
    expect(st.value.tasks[assigned.taskId]).toMatchObject({ state: 'retry_pending', attempt: 1 });
    expect(st.value.tasks[running.taskId]).toMatchObject({ state: 'retry_pending', attempt: 2 });
    expect(st.value.tasks[verifyOk.taskId]!.state).toBe('verifying');
    expect(st.value.tasks[acc1.taskId]!.state).toBe('accepted');
    expect(st.value.recoveries).toHaveLength(1);
    expect(st.value.session.resumedFrom?.[0]?.checkpointId).toBe(`${RUN}#1`);
    expect((await store.latestCheckpoint(RUN))?.reason).toBe('recovery_completed');
    const types: string[] = []; for await (const e of store.readEvents(RUN)) types.push(e.type);
    expect(types).toEqual(expect.arrayContaining(['recovery.started', 'recovery.interrupted_detected', 'task.skipped_on_resume', 'recovery.completed']));
    expect(types.filter((t) => t === 'task.skipped_on_resume')).toHaveLength(2);
    await svc.apply(rec);
    expect(resumed).toHaveLength(1);
  });

  it('verifying with changed worktree restarts the stage; exhausted attempts fail', async () => {
    const v = task('verifying', { stage: 'verify', workspace: ws('a') });
    const last = task('running', { stage: 'repair', attempt: 2, maxAttempts: 2, workspace: ws('b') });
    const { svc, store } = await setup([v, last], { patchMatches: false });
    const r = await svc.plan(RUN);
    expect(r.ok && r.value.toResume).toEqual([{ taskId: v.taskId, action: 'restart_stage' }]);
    const st = await store.load(RUN);
    expect(st.ok && st.value.tasks[last.taskId]).toMatchObject({ state: 'failed', stateReason: 'retries_exhausted' });
  });

  it('reconciles an existing marked PR with a persisted accepted result → accepted (no rerun)', async () => {
    const t = task('verifying', { stage: 'publish', workspace: ws('p'), lastExecutionId: 'x-1' });
    const pr: PullRequestRecord = { number: 42, title: 'NightGuard', head: t.workspace!.branch, base: 'main', author: 'ng', state: 'open', draft: true, headSha: 's', updatedAt: 'z', body: `<!-- nightguard:task=${t.taskId} run=${RUN} -->` };
    const { svc, store } = await setup([t], { prs: { [t.workspace!.branch]: pr }, accepted: ['x-1'] });
    const r = await svc.plan(RUN);
    expect(r.ok && r.value.toResume).toEqual([{ taskId: t.taskId, action: 'reconcile_pr' }]);
    const st = await store.load(RUN);
    expect(st.ok && st.value.tasks[t.taskId]).toMatchObject({ state: 'accepted', pullRequest: { number: 42, reused: true } });
  });

  it('PR exists without an accepted result → awaiting_human_review (never blindly restarted)', async () => {
    const t = task('verifying', { stage: 'verify', workspace: ws('h') });
    const pr: PullRequestRecord = { number: 9, title: '', head: t.workspace!.branch, base: 'main', author: 'ng', state: 'open', draft: true, headSha: 's', updatedAt: 'z', body: `<!-- nightguard:task=${t.taskId} -->` };
    const { svc } = await setup([t], { prs: { [t.workspace!.branch]: pr } });
    const r = await svc.plan(RUN);
    expect(r.ok && r.value.outcome).toBe('partially_recovered');
    expect(r.ok && r.value.needsHuman.map((x) => x.taskId)).toEqual([t.taskId]);
    expect(r.ok && r.value.toResume).toEqual([]);
  });

  it('refuses while the owning pid is alive (RUN_LOCKED)', async () => {
    const { svc, dir } = await setup([]);
    const { spawn } = await import('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},5000)']);
    await fs.writeFile(path.join(dir, RUN, 'pid'), String(child.pid));
    const r = await svc.plan(RUN);
    child.kill();
    expect(!r.ok && r.error.code).toBe('RUN_LOCKED');
  });

  it('corrupt state.json falls back to checkpoint snapshot + replayed events', async () => {
    const t = task('running', { stage: 'repair', workspace: ws('c') });
    const { svc, dir, store } = await setup([t]);
    await store.appendEvent({ runId: RUN, type: 'task.state_changed', taskId: t.taskId, data: { from: 'running', to: 'verifying' } });
    await fs.writeFile(path.join(dir, RUN, 'state.json'), '{broken');
    const r = await svc.plan(RUN);
    if (!r.ok) throw new Error(r.error.message);
    const types: string[] = []; for await (const e of store.readEvents(RUN)) types.push(e.type);
    expect(types).toContain('recovery.state_reconciled');
    expect(r.value.toResume[0]?.taskId).toBe(t.taskId); // treated as verifying (replayed)
  });

  it('corrupt state and no checkpoint → RECOVERY_UNSAFE', async () => {
    const { svc, dir } = await setup([]);
    await fs.rm(path.join(dir, RUN, 'checkpoints'), { recursive: true });
    await fs.writeFile(path.join(dir, RUN, 'state.json'), '{broken');
    const r = await svc.plan(RUN);
    expect(!r.ok && r.error.code).toBe('RECOVERY_UNSAFE');
  });
});

describe('RetryPolicy (F69)', () => {
  const p = new DefaultRetryPolicy();
  const e = (retryable: boolean, category: any = 'external_service') => ngError('TIRION_FAILED', category, 'x', { component: 'c', operation: 'o', retryable });
  it('backs off 30s/120s and stops at the limit', () => {
    expect(p.decide(e(true), 1, 3)).toMatchObject({ retry: true, delayMs: 30_000, nextState: 'retry_pending' });
    expect(p.decide(e(true), 2, 3)).toMatchObject({ retry: true, delayMs: 120_000 });
    expect(p.decide(e(true), 3, 3)).toMatchObject({ retry: false, reason: 'retries_exhausted', nextState: 'failed' });
  });
  it('non-retryable never retried; safety goes to human review; hard max 5', () => {
    expect(p.decide(e(false), 1, 5).retry).toBe(false);
    expect(p.decide(e(false, 'safety'), 1, 5).nextState).toBe('awaiting_human_review');
    expect(p.decide(e(true), 5, 99).retry).toBe(false);
  });
});
