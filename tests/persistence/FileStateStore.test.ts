import { promises as fs } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FileStateStore } from '../../src/persistence/FileStateStore.js';
import { FileIdempotencyLedger, opKeys } from '../../src/persistence/IdempotencyLedger.js';
import { FileTaskRegistry } from '../../src/persistence/TaskRegistry.js';
import { CheckpointService } from '../../src/core/checkpoints/CheckpointService.js';
import { RUN, session, task, tmpDir } from '../helpers/fixtures.js';

describe('FileStateStore (F63)', () => {
  it('creates, updates atomically and reloads identical state', async () => {
    const dir = tmpDir();
    const s = new FileStateStore({ runsDir: dir });
    await s.createRun(session());
    const t = task('running');
    await s.update(RUN, (st) => { st.tasks[t.taskId] = t; });
    const fresh = new FileStateStore({ runsDir: dir });
    const r = await fresh.load(RUN);
    expect(r.ok && r.value.tasks[t.taskId]?.state).toBe('running');
    expect((await fs.readdir(path.join(dir, RUN))).some((f) => f.includes('.tmp-'))).toBe(false);
  });

  it('refuses invalid mutations without touching disk', async () => {
    const dir = tmpDir();
    const s = new FileStateStore({ runsDir: dir });
    await s.createRun(session());
    const before = await fs.readFile(path.join(dir, RUN, 'state.json'), 'utf8');
    await expect(s.update(RUN, (st) => { (st.tasks as any).bad = { taskId: 'nope' }; })).rejects.toThrow(/STATE_CORRUPT/);
    expect(await fs.readFile(path.join(dir, RUN, 'state.json'), 'utf8')).toBe(before);
  });

  it('corrupt JSON → STATE_CORRUPT, wrong schemaVersion → STATE_INCOMPATIBLE, never reset', async () => {
    const dir = tmpDir();
    const s = new FileStateStore({ runsDir: dir });
    await s.createRun(session());
    const file = path.join(dir, RUN, 'state.json');
    await fs.writeFile(file, '{"schemaVersion":1,');
    let r = await new FileStateStore({ runsDir: dir }).load(RUN);
    expect(!r.ok && r.error.code).toBe('STATE_CORRUPT');
    expect(await fs.readFile(file, 'utf8')).toBe('{"schemaVersion":1,');
    await fs.writeFile(file, JSON.stringify({ schemaVersion: 99 }));
    r = await new FileStateStore({ runsDir: dir }).load(RUN);
    expect(!r.ok && r.error.code).toBe('STATE_INCOMPATIBLE');
    r = await new FileStateStore({ runsDir: dir }).load('ng-missing');
    expect(!r.ok && r.error.code).toBe('RUN_NOT_FOUND');
  });

  it('events: monotonic seq across restarts, truncated tail discarded with warning, mid-file garbage fatal', async () => {
    const dir = tmpDir();
    const s = new FileStateStore({ runsDir: dir });
    await s.createRun(session());
    await s.appendEvent({ runId: RUN, type: 'a', data: {} });
    await s.appendEvent({ runId: RUN, type: 'b', data: {} });
    const ev = path.join(dir, RUN, 'events.jsonl');
    await fs.appendFile(ev, '{"seq":3,"ty');
    const warnings: string[] = [];
    const s2 = new FileStateStore({ runsDir: dir, warn: (m) => warnings.push(m) });
    await s2.load(RUN);
    expect(warnings[0]).toMatch(/truncated/);
    const e3 = await s2.appendEvent({ runId: RUN, type: 'c', data: {} });
    expect(e3.seq).toBe(3);
    const all = []; for await (const e of s2.readEvents(RUN)) all.push(e.seq);
    expect(all).toEqual([1, 2, 3]);
    const after = []; for await (const e of s2.readEvents(RUN, { afterSeq: 2 })) after.push(e.type);
    expect(after).toEqual(['c']);
    await fs.writeFile(ev, 'garbage\n{"seq":1}\n');
    await expect(new FileStateStore({ runsDir: dir }).load(RUN)).rejects.toThrow(/STATE_CORRUPT/);
  });

  it('serialises concurrent updates per run', async () => {
    const s = new FileStateStore({ runsDir: tmpDir() });
    await s.createRun(session());
    const ts = Array.from({ length: 25 }, () => task());
    await Promise.all(ts.map((t) => s.update(RUN, (st) => { st.tasks[t.taskId] = t; })));
    const r = await s.load(RUN);
    expect(r.ok && Object.keys(r.value.tasks).length).toBe(25);
  });
});

describe('Checkpoints (F64)', () => {
  it('writes increasing seqs with valid snapshot hash and emits events', async () => {
    const dir = tmpDir();
    const s = new FileStateStore({ runsDir: dir });
    const cps = new CheckpointService(s);
    await s.createRun(session());
    const done = task('accepted'), pending = task('running');
    await s.update(RUN, (st) => { st.tasks[done.taskId] = done; st.tasks[pending.taskId] = pending; });
    const a = await cps.write(RUN, 'run_started');
    const b = await cps.onTaskTransition(RUN, 'verifying');
    expect(await cps.onTaskTransition(RUN, 'running')).toBeNull();
    expect(a.ok && b?.ok).toBe(true);
    const latest = await new FileStateStore({ runsDir: dir }).latestCheckpoint(RUN);
    expect(latest?.seq).toBe(2);
    expect(latest?.completedTaskIds).toEqual([done.taskId]);
    expect(latest?.pendingTaskIds).toEqual([pending.taskId]);
    const types = []; for await (const e of s.readEvents(RUN)) types.push(e.type);
    expect(types.filter((t) => t === 'checkpoint.written')).toHaveLength(2);
  });

  it('skips a checkpoint whose snapshot hash does not match', async () => {
    const dir = tmpDir();
    const s = new FileStateStore({ runsDir: dir });
    await s.createRun(session());
    await s.writeCheckpoint(RUN, 'run_started');
    await s.writeCheckpoint(RUN, 'periodic');
    await fs.appendFile(path.join(dir, RUN, 'checkpoints', '2.state.json'), ' ');
    expect((await s.latestCheckpoint(RUN))?.seq).toBe(1);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('read-only dir → checkpoint.failed + CHECKPOINT_WRITE_FAILED, service flags pause', async () => {
    const dir = tmpDir();
    const s = new FileStateStore({ runsDir: dir });
    let paused = false;
    const cps = new CheckpointService(s, () => { paused = true; });
    await s.createRun(session());
    await fs.chmod(path.join(dir, RUN, 'checkpoints'), 0o500);
    const r = await cps.write(RUN, 'periodic');
    await fs.chmod(path.join(dir, RUN, 'checkpoints'), 0o700);
    expect(!r.ok && r.error.code).toBe('CHECKPOINT_WRITE_FAILED');
    expect(paused && cps.failed).toBe(true);
  });
});

describe('History (F70) and index', () => {
  it('keeps every attempt across retries and runs', async () => {
    const dir = tmpDir();
    const s = new FileStateStore({ runsDir: dir });
    await s.createRun(session());
    await s.createRun(session('ng-20261222-020000-ffffff'));
    for (const attempt of [1, 2]) {
      await s.appendHistory({ runId: RUN, taskId: 't-1', issueId: 'i', attempt, stage: 'repair', executionId: `x-t-1-${attempt}-repair`, status: 'failed', startedAt: 'z' });
    }
    expect((await s.listHistory({ runId: RUN, taskId: 't-1' })).map((h) => h.attempt)).toEqual([1, 2]);
    await s.update(RUN, (st) => { st.session.state = 'completed'; });
    const runs = await new FileStateStore({ runsDir: dir }).listRuns();
    expect(runs).toHaveLength(2);
    expect(runs.find((r) => r.runId === RUN)?.state).toBe('completed');
  });
});

describe('TaskRegistry (F66) and IdempotencyLedger (F71)', () => {
  it('dedupes within a run and skips completed tasks from earlier runs', async () => {
    const dir = tmpDir();
    const s = new FileStateStore({ runsDir: dir });
    const reg = new FileTaskRegistry({ store: s });
    await s.createRun(session());
    const t = task('queued');
    expect((await reg.upsert(RUN, t)).action).toBe('created');
    expect((await reg.upsert(RUN, t)).action).toBe('linked_existing');
    await s.update(RUN, (st) => { st.tasks[t.taskId]!.state = 'accepted'; st.tasks[t.taskId]!.pullRequest = { number: 7, url: 'u', head: 'h', base: 'main', draft: true, createdAt: 'z', reused: false }; });
    const run2 = 'ng-20261223-000000-000002';
    await s.createRun(session(run2));
    const d = await reg.upsert(run2, { ...t, runId: run2, state: 'queued' });
    expect(d).toMatchObject({ action: 'skipped_completed', existingRunId: RUN });
    const r2 = await s.load(run2);
    expect(r2.ok && Object.keys(r2.value.tasks)).toEqual([]);
  });

  it('ledger survives restart and runs an op once', async () => {
    const file = path.join(tmpDir(), 'ledger.json');
    let calls = 0;
    const op = async () => ({ n: ++calls });
    expect(await new FileIdempotencyLedger(file).once(opKeys.pr('b'), op)).toEqual({ n: 1 });
    expect(await new FileIdempotencyLedger(file).once(opKeys.pr('b'), op)).toEqual({ n: 1 });
    expect(calls).toBe(1);
  });
});
