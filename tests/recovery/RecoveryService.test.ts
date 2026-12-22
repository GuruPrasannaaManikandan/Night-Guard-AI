import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Task } from '../../src/contracts/tasks.js';
import type { PullRequestRecord, VerificationResult } from '../../src/contracts/verification.js';
import type { FileStateStore } from '../../src/persistence/FileStateStore.js';
import { DefaultRecoveryService } from '../../src/recovery/RecoveryService.js';
import { verificationArtifactPath } from '../../src/verification/artifacts.js';
import { RUN_ID, task } from '../fakes/fixtures.js';
import { eventTypes, fileHarness, passingEvidence } from '../helpers/deeraj.js';

const now = () => new Date().toISOString();
const ws = (b: string) => ({
  path: `/wt/${b}`,
  branch: `nightguard/${RUN_ID}/${b}`,
  baseSha: 'a'.repeat(40),
  createdAt: now(),
});
type PR = PullRequestRecord & { body?: string };

async function setup(
  tasks: Task[],
  o: { prs?: Record<string, PR>; patchMatches?: boolean; accepted?: Task[] } = {},
) {
  const h = await fileHarness(tasks);
  for (const t of o.accepted ?? []) {
    const r: VerificationResult = {
      taskId: t.taskId,
      executionId: t.lastExecutionId!,
      revision: 'r1',
      decision: 'accepted',
      reasons: [],
      evidence: passingEvidence('r1', t.taskId),
      decidedAt: now(),
    };
    await h.store.writeArtifact(RUN_ID, verificationArtifactPath(t.lastExecutionId!), r);
  }
  await h.store.writeCheckpoint(RUN_ID, 'run_started');
  const resets: string[] = [];
  // One store per process (two instances on one run would overwrite each other's cached state).
  // forget() drops the cache so recovery reads from disk like a freshly started process.
  const fresh = h.store;
  fresh.forget(RUN_ID);
  const svc = new DefaultRecoveryService({
    store: fresh,
    bus: h.bus,
    transition: (runId, taskId, to, ctx) => h.sm.transition(runId, taskId, to, ctx),
    workspace: {
      exists: async () => true,
      reset: async (w) => void resets.push(w.branch),
      patchMatches: async () => o.patchMatches ?? false,
    },
    findPullRequestByHead: async (b) => ({ ok: true, value: o.prs?.[b] ?? null }),
    repoHtmlUrl: 'https://github.com/o/r',
  });
  return { ...h, svc, resets, fresh };
}
const stateOf = async (store: FileStateStore) => {
  store.forget(RUN_ID);
  const r = await store.load(RUN_ID);
  if (!r.ok) throw new Error(r.error.message);
  return r.value;
};
const pr = (t: Task, n: number, marker = true): PR => ({
  number: n,
  title: 'NightGuard',
  head: t.workspace!.branch,
  base: 'main',
  author: 'ng',
  state: 'open',
  draft: true,
  headSha: 's',
  updatedAt: now(),
  body: marker ? `<!-- nightguard:task=${t.taskId} run=${RUN_ID} -->` : 'hand-made',
});

describe('RecoveryService (F65, F67, F68) through the real TaskStateMachine', () => {
  it('pull-the-plug: completed kept; assigned/running/retry_pending requeued with correct attempts', async () => {
    const acc = task('acc', {
      state: 'accepted',
      pullRequest: {
        number: 1,
        url: 'u',
        head: 'h',
        base: 'main',
        draft: true,
        createdAt: now(),
        reused: false,
      },
    });
    const failed = task('fail', { state: 'failed', stateReason: 'x' });
    const assigned = task('asg', { state: 'assigned', stage: 'repair' });
    const running = task('run', { state: 'running', stage: 'repair', workspace: ws('run') });
    const waiting = task('wait', { state: 'retry_pending', stateReason: 'TIRION_TIMEOUT' });
    const queued = task('q');
    const { svc, fresh, resets } = await setup([acc, failed, assigned, running, waiting, queued]);

    const r = await svc.plan(RUN_ID);
    if (!r.ok) throw new Error(r.error.message);
    expect(r.value.fromCheckpointSeq).toBe(1);
    expect(r.value.completed.sort()).toEqual([acc.taskId, failed.taskId].sort());
    expect(r.value.toResume).toEqual(
      expect.arrayContaining(
        [assigned, running, waiting].map((t) => ({ taskId: t.taskId, action: 'restart_stage' })),
      ),
    );
    expect(r.value.toResume.some((x) => x.taskId === queued.taskId)).toBe(false);
    expect((await stateOf(fresh)).tasks[running.taskId]!.state).toBe('running'); // plan is read-only

    await svc.apply(r.value);
    const s = await stateOf(fresh);
    expect(s.tasks[assigned.taskId]).toMatchObject({ state: 'queued', attempt: 1 }); // never started
    expect(s.tasks[running.taskId]).toMatchObject({ state: 'queued', attempt: 2 });
    expect(s.tasks[waiting.taskId]).toMatchObject({ state: 'queued', attempt: 2 });
    expect(s.tasks[acc.taskId]!.state).toBe('accepted');
    expect(s.tasks[failed.taskId]!.state).toBe('failed');
    expect(resets).toEqual([running.workspace!.branch]);
    expect(s.session.resumedFrom).toHaveLength(1);
    expect((await fresh.latestCheckpoint(RUN_ID))?.reason).toBe('recovery_completed');
    const types = await eventTypes(fresh);
    for (const t of [
      'recovery.started',
      'recovery.interrupted_detected',
      'task.skipped_on_resume',
      'recovery.completed',
      'workspace.reset',
    ]) {
      expect(types).toContain(t);
    }
    expect(types.filter((t) => t === 'task.skipped_on_resume')).toHaveLength(2);
  });

  it('running task on its last attempt → failed (retries_exhausted), never a 3rd attempt', async () => {
    const last = task('last', {
      state: 'running',
      stage: 'repair',
      attempt: 2,
      maxAttempts: 2,
      workspace: ws('last'),
    });
    const { svc, fresh } = await setup([last]);
    const r = await svc.plan(RUN_ID);
    await svc.apply(r.ok ? r.value : (undefined as never));
    expect((await stateOf(fresh)).tasks[last.taskId]).toMatchObject({
      state: 'failed',
      stateReason: 'retries_exhausted',
      attempt: 2,
    });
  });

  it('verifying with unchanged worktree plans rerun_verification; without an engine hook it falls back to restart', async () => {
    const v = task('ver', { state: 'verifying', stage: 'verify', workspace: ws('ver') });
    const { svc, fresh } = await setup([v], { patchMatches: true });
    const r = await svc.plan(RUN_ID);
    expect(r.ok && r.value.toResume).toEqual([{ taskId: v.taskId, action: 'rerun_verification' }]);
    await svc.apply(r.ok ? r.value : (undefined as never));
    expect((await stateOf(fresh)).tasks[v.taskId]).toMatchObject({ state: 'queued', attempt: 2 });
    expect(await eventTypes(fresh)).toContain('recovery.state_reconciled');
  });

  it('marked PR + persisted accepted result → interrupted → accepted (reconcile_pr, pr.reused), not re-run', async () => {
    const t = task('pr', {
      state: 'verifying',
      stage: 'verify',
      workspace: ws('pr'),
      lastExecutionId: 'x-pr-1-verify',
    });
    const { svc, fresh } = await setup([t], { prs: { [t.workspace!.branch]: pr(t, 42) }, accepted: [t] });
    const r = await svc.plan(RUN_ID);
    expect(r.ok && r.value.toResume).toEqual([{ taskId: t.taskId, action: 'reconcile_pr' }]);
    await svc.apply(r.ok ? r.value : (undefined as never));
    expect((await stateOf(fresh)).tasks[t.taskId]).toMatchObject({
      state: 'accepted',
      pullRequest: { number: 42, reused: true, url: 'https://github.com/o/r/pull/42' },
    });
    expect(await eventTypes(fresh)).toContain('pr.reused');
  });

  it('PR without accepted result, or without marker → awaiting_human_review (never blindly restarted)', async () => {
    const a = task('h1', { state: 'verifying', stage: 'verify', workspace: ws('h1') });
    const b = task('h2', { state: 'verifying', stage: 'verify', workspace: ws('h2') });
    const { svc, fresh } = await setup([a, b], {
      prs: { [a.workspace!.branch]: pr(a, 9), [b.workspace!.branch]: pr(b, 10, false) },
    });
    const r = await svc.plan(RUN_ID);
    expect(r.ok && r.value.outcome).toBe('partially_recovered');
    expect(r.ok && r.value.needsHuman.map((x) => x.taskId).sort()).toEqual([a.taskId, b.taskId].sort());
    await svc.apply(r.ok ? r.value : (undefined as never));
    const s = await stateOf(fresh);
    expect(s.tasks[a.taskId]!.state).toBe('awaiting_human_review');
    expect(s.tasks[b.taskId]!.state).toBe('awaiting_human_review');
  });

  it('refuses while the owning pid is alive (RUN_LOCKED)', async () => {
    const { svc, store } = await setup([]);
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},10000)']);
    await store.writeArtifact(RUN_ID, 'pid.json', { pid: child.pid });
    const r = await svc.plan(RUN_ID);
    child.kill();
    expect(!r.ok && r.error.code).toBe('RUN_LOCKED');
  });

  it('corrupt state.json → checkpoint snapshot + replayed events; no checkpoint → RECOVERY_UNSAFE', async () => {
    const t = task('cor', { state: 'running', stage: 'repair', workspace: ws('cor') });
    const { svc, runsDir, fresh } = await setup([t]);
    await fs.writeFile(path.join(runsDir, RUN_ID, 'state.json'), '{broken');
    const r = await svc.plan(RUN_ID);
    if (!r.ok) throw new Error(r.error.message);
    expect(r.value.toResume).toEqual([{ taskId: t.taskId, action: 'restart_stage' }]);
    expect(await eventTypes(fresh)).toContain('recovery.state_reconciled');

    const other = await setup([]);
    await fs.rm(path.join(other.runsDir, RUN_ID, 'checkpoints'), { recursive: true });
    await fs.writeFile(path.join(other.runsDir, RUN_ID, 'state.json'), '{broken');
    const bad = await other.svc.plan(RUN_ID);
    expect(!bad.ok && bad.error.code).toBe('RECOVERY_UNSAFE');
  });
});
