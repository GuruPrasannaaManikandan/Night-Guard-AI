import { promises as fs } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FileIdempotencyLedger, opKeys } from '../../src/persistence/IdempotencyLedger.js';
import { FileStateStore } from '../../src/persistence/FileStateStore.js';
import { FileTaskRegistry } from '../../src/persistence/TaskRegistry.js';
import { DefaultRetryPolicy } from '../../src/recovery/RetryPolicy.js';
import { makeError } from '../../src/core/errors.js';
import { RUN_ID, session, task } from '../fakes/fixtures.js';
import { eventTypes, fileHarness, tmpDir } from '../helpers/deeraj.js';

describe('FileStateStore (F63)', () => {
  it('creates, updates atomically and reloads identical state in a fresh instance', async () => {
    const t = task('a', { state: 'running' });
    const { runsDir } = await fileHarness([t]);
    const r = await new FileStateStore({ runsDir }).load(RUN_ID);
    expect(r.ok && r.value.tasks[t.taskId]?.state).toBe('running');
    expect((await fs.readdir(path.join(runsDir, RUN_ID))).some((f) => f.includes('.tmp-'))).toBe(false);
  });

  it('refuses invalid mutations without touching disk', async () => {
    const { store, runsDir } = await fileHarness();
    const file = path.join(runsDir, RUN_ID, 'state.json');
    const before = await fs.readFile(file, 'utf8');
    await expect(
      store.update(RUN_ID, (s) => {
        (s.tasks as Record<string, unknown>)['bad'] = { taskId: 'nope' };
      }),
    ).rejects.toThrow(/STATE_CORRUPT/);
    expect(await fs.readFile(file, 'utf8')).toBe(before);
  });

  it('corrupt JSON → STATE_CORRUPT, other schemaVersion → STATE_INCOMPATIBLE, never reset', async () => {
    const { runsDir } = await fileHarness();
    const file = path.join(runsDir, RUN_ID, 'state.json');
    await fs.writeFile(file, '{"schemaVersion":1,');
    let r = await new FileStateStore({ runsDir }).load(RUN_ID);
    expect(!r.ok && r.error.code).toBe('STATE_CORRUPT');
    expect(await fs.readFile(file, 'utf8')).toBe('{"schemaVersion":1,');
    await fs.writeFile(file, JSON.stringify({ schemaVersion: 99 }));
    r = await new FileStateStore({ runsDir }).load(RUN_ID);
    expect(!r.ok && r.error.code).toBe('STATE_INCOMPATIBLE');
    r = await new FileStateStore({ runsDir }).load('ng-20990101-000000-000000');
    expect(!r.ok && r.error.code).toBe('RUN_NOT_FOUND');
  });

  it('events: seq monotonic across restarts; truncated tail discarded with warning; mid-file garbage fatal', async () => {
    const { bus, runsDir } = await fileHarness();
    await bus.emit({ runId: RUN_ID, type: 'task.created', data: {} });
    await bus.emit({ runId: RUN_ID, type: 'task.created', data: {} });
    const ev = path.join(runsDir, RUN_ID, 'events.jsonl');
    await fs.appendFile(ev, '{"seq":3,"ty');
    const warnings: string[] = [];
    const s2 = new FileStateStore({ runsDir, warn: (m) => warnings.push(m) });
    const onDisk = await fs.readFile(ev, 'utf8');
    await s2.load(RUN_ID);
    expect(await eventTypes(s2)).toHaveLength(2);
    expect(warnings[0]).toMatch(/truncated/);
    expect(await fs.readFile(ev, 'utf8')).toBe(onDisk); // reading never edits a log its owner may be writing
    expect((await s2.appendEvent({ runId: RUN_ID, type: 'task.started', data: {} })).seq).toBe(3);
    const after: string[] = [];
    for await (const e of s2.readEvents(RUN_ID, { afterSeq: 2 })) after.push(e.type);
    expect(after).toEqual(['task.started']);
    await fs.writeFile(ev, 'garbage\n{"seq":1}\n');
    await expect(eventTypes(new FileStateStore({ runsDir }))).rejects.toThrow(/STATE_CORRUPT/);
  });

  it('a crash that lost only the newline, or cut a history line, does not corrupt the log on the next append', async () => {
    const { bus, store, runsDir } = await fileHarness();
    await bus.emit({ runId: RUN_ID, type: 'task.created', data: {} });
    const ev = path.join(runsDir, RUN_ID, 'events.jsonl');
    await fs.writeFile(ev, (await fs.readFile(ev, 'utf8')).trimEnd()); // complete record, no newline
    const rec = { runId: RUN_ID, taskId: task('a').taskId, attempt: 1 } as never;
    await store.appendHistory(rec);
    await fs.appendFile(path.join(runsDir, RUN_ID, 'history.jsonl'), '{"runId":"ng');

    const s2 = new FileStateStore({ runsDir });
    expect((await s2.appendEvent({ runId: RUN_ID, type: 'task.started', data: {} })).seq).toBe(2);
    expect(await eventTypes(s2)).toEqual(['task.created', 'task.started']);
    await s2.appendHistory(rec);
    expect(await s2.listHistory({ runId: RUN_ID })).toHaveLength(2);
  });

  it('load() running alongside updates and events loses nothing and repeats no seq', async () => {
    const { store } = await fileHarness();
    const ts = Array.from({ length: 40 }, (_, i) => task(`l${i}`));
    await Promise.all(
      ts.flatMap((t) => [
        store.update(RUN_ID, (s) => void (s.tasks[t.taskId] = t)),
        store.load(RUN_ID),
        store.appendEvent({ runId: RUN_ID, type: 'task.created', data: {} }),
      ]),
    );
    store.forget(RUN_ID);
    const r = await store.load(RUN_ID);
    expect(r.ok && Object.keys(r.value.tasks)).toHaveLength(40);
    const seqs: number[] = [];
    for await (const e of store.readEvents(RUN_ID)) seqs.push(e.seq);
    expect(seqs).toEqual(ts.map((_, i) => i + 1));
  });

  it('an update succeeds while another process briefly holds state.json open (Windows sharing)', async () => {
    const { store, runsDir } = await fileHarness();
    const fh = await fs.open(path.join(runsDir, RUN_ID, 'state.json'), 'r');
    setTimeout(() => void fh.close(), 200);
    const t = task('held');
    await store.update(RUN_ID, (s) => void (s.tasks[t.taskId] = t));
    const r = await new FileStateStore({ runsDir }).load(RUN_ID);
    expect(r.ok && r.value.tasks[t.taskId]?.taskId).toBe(t.taskId);
  });

  it('serialises concurrent updates per run', async () => {
    const { store } = await fileHarness();
    const ts = Array.from({ length: 25 }, (_, i) => task(`c${i}`));
    await Promise.all(ts.map((t) => store.update(RUN_ID, (s) => void (s.tasks[t.taskId] = t))));
    const r = await store.load(RUN_ID);
    expect(r.ok && Object.keys(r.value.tasks)).toHaveLength(25);
  });

  it('writeArtifact is atomic, readable, and cannot escape the run dir', async () => {
    const { store } = await fileHarness();
    expect((await store.writeArtifact(RUN_ID, 'pid.json', { pid: 1 })).ok).toBe(true);
    expect(await store.readArtifact(RUN_ID, 'pid.json')).toEqual({ pid: 1 });
    const bad = await store.writeArtifact(RUN_ID, '../../escape.json', {});
    expect(!bad.ok && bad.error.code).toBe('ILLEGAL_STATE');
  });
});

describe('Checkpoints (F64)', () => {
  it('increasing seqs, valid snapshot hash, completed/pending split, checkpoint.written events', async () => {
    const done = task('d', { state: 'accepted' });
    const pending = task('p', { state: 'running' });
    const { store, runsDir } = await fileHarness([done, pending]);
    expect((await store.writeCheckpoint(RUN_ID, 'run_started')).ok).toBe(true);
    expect((await store.writeCheckpoint(RUN_ID, 'task_transition')).ok).toBe(true);
    const latest = await new FileStateStore({ runsDir }).latestCheckpoint(RUN_ID);
    expect(latest).toMatchObject({
      seq: 2,
      completedTaskIds: [done.taskId],
      pendingTaskIds: [pending.taskId],
    });
    expect((await eventTypes(store)).filter((t) => t === 'checkpoint.written')).toHaveLength(2);
  });

  it('skips a checkpoint whose snapshot hash does not match', async () => {
    const { store, runsDir } = await fileHarness();
    await store.writeCheckpoint(RUN_ID, 'run_started');
    await store.writeCheckpoint(RUN_ID, 'periodic');
    await fs.appendFile(path.join(runsDir, RUN_ID, 'checkpoints', '2.state.json'), ' ');
    expect((await store.latestCheckpoint(RUN_ID))?.seq).toBe(1);
  });

  it('checkpoint directory unusable (any OS) → CHECKPOINT_WRITE_FAILED + checkpoint.failed', async () => {
    const { store, runsDir } = await fileHarness();
    const dir = path.join(runsDir, RUN_ID, 'checkpoints');
    await fs.rm(dir, { recursive: true });
    await fs.writeFile(dir, 'not a directory');
    const r = await store.writeCheckpoint(RUN_ID, 'periodic');
    expect(!r.ok && r.error.code).toBe('CHECKPOINT_WRITE_FAILED');
    expect(await eventTypes(store)).toContain('checkpoint.failed');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'read-only dir → CHECKPOINT_WRITE_FAILED + checkpoint.failed',
    async () => {
      const { store, runsDir } = await fileHarness();
      const dir = path.join(runsDir, RUN_ID, 'checkpoints');
      await fs.chmod(dir, 0o500);
      const r = await store.writeCheckpoint(RUN_ID, 'periodic');
      await fs.chmod(dir, 0o700);
      expect(!r.ok && r.error.code).toBe('CHECKPOINT_WRITE_FAILED');
      expect(await eventTypes(store)).toContain('checkpoint.failed');
    },
  );
});

describe('History (F70) and run index', () => {
  it('keeps every attempt across retries and lists runs with their state', async () => {
    const { store, runsDir } = await fileHarness();
    await store.createRun(session('ng-20261222-020000-ffffff'));
    for (const attempt of [1, 2]) {
      await store.appendHistory({
        runId: RUN_ID,
        taskId: 't-1',
        issueId: 'i',
        attempt,
        stage: 'repair',
        executionId: `x-t-1-${attempt}-repair`,
        status: 'failed',
        startedAt: 'z',
      });
    }
    expect((await store.listHistory({ runId: RUN_ID, taskId: 't-1' })).map((h) => h.attempt)).toEqual([1, 2]);
    await store.update(RUN_ID, (s) => void (s.session.state = 'completed'));
    const runs = await new FileStateStore({ runsDir }).listRuns();
    expect(runs).toHaveLength(2);
    expect(runs.find((r) => r.runId === RUN_ID)?.state).toBe('completed');
  });
});

describe('TaskRegistry (F66) and IdempotencyLedger (F71)', () => {
  it('dedupes within a run and skips tasks completed with a PR in an earlier run', async () => {
    const { store, bus } = await fileHarness();
    const reg = new FileTaskRegistry({ store, bus });
    const t = task('dup');
    expect((await reg.upsert(RUN_ID, t)).action).toBe('created');
    expect((await reg.upsert(RUN_ID, t)).action).toBe('linked_existing');
    await store.update(RUN_ID, (s) => {
      s.tasks[t.taskId]!.state = 'accepted';
      s.tasks[t.taskId]!.pullRequest = {
        number: 7,
        url: 'u',
        head: 'h',
        base: 'main',
        draft: true,
        createdAt: new Date().toISOString(),
        reused: false,
      };
    });
    const run2 = 'ng-20261223-000000-000002';
    await store.createRun(session(run2));
    expect((await reg.upsert(run2, { ...t, runId: run2, state: 'queued' })).action).toBe('skipped_completed');
    const r2 = await store.load(run2);
    expect(r2.ok && Object.keys(r2.value.tasks)).toEqual([]);
    const types = await eventTypes(store);
    expect(types).toContain('task.created');
    expect(types).toContain('task.deduplicated');
  });

  it('the next night: an issue with an open PR gets no second one, although main moved', async () => {
    const pullRequest = {
      number: 7,
      url: 'u',
      head: 'h',
      base: 'main',
      draft: true,
      createdAt: new Date().toISOString(),
      reused: false,
    };
    // taskId contains the base SHA, so the same issue has another taskId once main has moved
    const first = task('moved', { state: 'accepted', pullRequest });
    const second = { ...task('other'), issueId: first.issueId, runId: 'ng-20261223-000000-000002' };
    expect(second.taskId).not.toBe(first.taskId);
    const tonight = async (o: { open: boolean; repositoryId?: string }) => {
      const { store, bus } = await fileHarness([first]);
      const s = session(second.runId);
      await store.createRun({ ...s, repositoryId: o.repositoryId ?? s.repositoryId });
      const reg = new FileTaskRegistry({ store, bus, isPullRequestOpen: async () => o.open });
      return (await reg.upsert(second.runId, second)).action;
    };
    expect(await tonight({ open: true })).toBe('skipped_completed');
    expect(await tonight({ open: false })).toBe('created'); // closed without fixing the issue
    expect(await tonight({ open: true, repositoryId: 'fedcba654321' })).toBe('created'); // another repository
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

describe('RetryPolicy (F69)', () => {
  const p = new DefaultRetryPolicy();
  const e = (code: 'TIRION_FAILED' | 'CHANGE_OUT_OF_SCOPE' | 'CONFIG_INVALID') =>
    makeError(code, 'x', 'c', 'o');
  it('backs off 30 s / 120 s and stops at the limit with retries_exhausted', () => {
    expect(p.decide(e('TIRION_FAILED'), 1, 3)).toMatchObject({
      retry: true,
      delayMs: 30_000,
      nextState: 'retry_pending',
    });
    expect(p.decide(e('TIRION_FAILED'), 2, 3)).toMatchObject({ retry: true, delayMs: 120_000 });
    expect(p.decide(e('TIRION_FAILED'), 3, 3)).toMatchObject({
      retry: false,
      reason: 'retries_exhausted',
      nextState: 'failed',
    });
  });
  it('non-retryable never retried; safety → awaiting_human_review; hard max 5', () => {
    expect(p.decide(e('CONFIG_INVALID'), 1, 5).retry).toBe(false);
    expect(p.decide(e('CHANGE_OUT_OF_SCOPE'), 1, 5).nextState).toBe('awaiting_human_review');
    expect(p.decide(e('TIRION_FAILED'), 5, 99).retry).toBe(false);
  });
});
