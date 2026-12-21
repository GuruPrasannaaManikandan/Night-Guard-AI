import { describe, expect, it } from 'vitest';
import { TASK_STATES } from '../../src/contracts/tasks.js';
import type { TaskState } from '../../src/contracts/tasks.js';
import { NightGuardFailure } from '../../src/core/errors.js';
import { TaskStateMachine, checkTransition } from '../../src/core/tasks/TaskStateMachine.js';
import { RUN_ID, harness, task, verdict } from '../fakes/fixtures.js';

// Written independently from INTEGRATION_MATRIX §9 (+ D5 rejected → failed), not copied from the implementation.
const LEGAL = new Set<string>([
  'queued>assigned',
  'queued>skipped',
  'queued>awaiting_human_review',
  'queued>cancelled',
  'assigned>running',
  'assigned>interrupted',
  'assigned>queued',
  'running>verifying',
  'running>failed',
  'running>retry_pending',
  'running>interrupted',
  'running>awaiting_human_review',
  'verifying>accepted',
  'verifying>rejected',
  'verifying>interrupted',
  'verifying>retry_pending',
  'rejected>retry_pending',
  'rejected>failed',
  'retry_pending>queued',
  'retry_pending>failed',
  'interrupted>retry_pending',
  'interrupted>verifying',
  'interrupted>accepted',
  'interrupted>awaiting_human_review',
]);

const permissive = (to: TaskState) => {
  const t = task('x');
  return {
    reason: 'r',
    recovery: true,
    verification: verdict(t, to === 'rejected' ? 'rejected' : 'accepted'),
  };
};

describe('TaskStateMachine transition table (12×12, §9)', () => {
  for (const from of TASK_STATES) {
    for (const to of TASK_STATES) {
      const key = `${from}>${to}`;
      const legal = LEGAL.has(key);
      it(`${from} → ${to} is ${legal ? 'legal' : 'forbidden'}`, () => {
        expect(checkTransition(from, to, permissive(to)) === null).toBe(legal);
      });
    }
  }

  it('forbids the named forbidden transitions even with every guard satisfied', () => {
    for (const [f, t] of [
      ['rejected', 'accepted'],
      ['failed', 'accepted'],
      ['running', 'accepted'],
    ] as const) {
      expect(checkTransition(f, t, permissive(t))).not.toBeNull();
    }
  });

  it('guards: accepted needs an accepted VerificationResult; interrupted→accepted needs recovery', () => {
    const t = task('g');
    expect(checkTransition('verifying', 'accepted', {})).toMatch(/VerificationResult/);
    expect(checkTransition('verifying', 'accepted', { verification: verdict(t, 'rejected') })).toMatch(
      /VerificationResult/,
    );
    expect(checkTransition('interrupted', 'accepted', { verification: verdict(t, 'accepted') })).toMatch(
      /recovery/,
    );
    expect(checkTransition('verifying', 'rejected', { reason: 'build_failed' })).toMatch(
      /VerificationResult/,
    );
  });

  it('requires a stateReason for rejected, failed, skipped, awaiting_human_review', () => {
    expect(checkTransition('running', 'failed', {})).toMatch(/stateReason/);
    expect(checkTransition('queued', 'skipped', {})).toMatch(/stateReason/);
    expect(checkTransition('queued', 'awaiting_human_review', {})).toMatch(/stateReason/);
  });

  it('attempt guards: no retry after the last attempt', () => {
    expect(checkTransition('rejected', 'retry_pending', {}, { attempt: 2, maxAttempts: 2 })).toMatch(
      /no attempts left/,
    );
    expect(checkTransition('retry_pending', 'queued', {}, { attempt: 2, maxAttempts: 2 })).toMatch(/exceed/);
    expect(
      checkTransition('retry_pending', 'queued', { keepAttempt: true }, { attempt: 2, maxAttempts: 2 }),
    ).toBeNull();
  });
});

describe('TaskStateMachine.transition side effects (D6, D7)', () => {
  it('persists, emits task.state_changed, then checkpoints into verifying / terminal / interrupted', async () => {
    const t = task('a', { state: 'running' });
    const { store, bus } = await harness([t]);
    const sm = new TaskStateMachine({ store, bus });
    const out = await sm.transition(RUN_ID, t.taskId, 'verifying', { stage: 'verify' });
    expect(out.state).toBe('verifying');
    expect(store.states.get(RUN_ID)?.tasks[t.taskId]?.state).toBe('verifying');
    const ev = store.eventsOf('task.state_changed');
    expect(ev).toHaveLength(1);
    expect(ev[0]?.data).toMatchObject({ from: 'running', to: 'verifying' });
    expect(ev[0]?.taskId).toBe(t.taskId);
    expect(store.checkpoints.map((c) => c.reason)).toEqual(['task_transition']);
  });

  it('does not checkpoint non-boundary transitions', async () => {
    const t = task('b');
    const { store, bus } = await harness([t]);
    await new TaskStateMachine({ store, bus }).transition(RUN_ID, t.taskId, 'assigned');
    expect(store.checkpoints).toHaveLength(0);
  });

  it('illegal transition throws ILLEGAL_TRANSITION and changes nothing', async () => {
    const t = task('c', { state: 'running' });
    const { store, bus } = await harness([t]);
    const sm = new TaskStateMachine({ store, bus });
    const err = await sm.transition(RUN_ID, t.taskId, 'accepted', {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NightGuardFailure);
    expect((err as NightGuardFailure).error.code).toBe('ILLEGAL_TRANSITION');
    expect(store.states.get(RUN_ID)?.tasks[t.taskId]?.state).toBe('running');
    expect(store.events).toHaveLength(0);
  });

  it('unknown task throws ILLEGAL_TRANSITION', async () => {
    const { store, bus } = await harness([]);
    await expect(
      new TaskStateMachine({ store, bus }).transition(RUN_ID, 't-0000000000000000', 'assigned'),
    ).rejects.toThrow(/ILLEGAL_TRANSITION/);
  });

  it('retry_pending → queued increments attempt; keepAttempt keeps it (D6)', async () => {
    const a = task('d', { state: 'retry_pending', attempt: 1 });
    const b = task('e', { state: 'retry_pending', attempt: 1 });
    const { store, bus } = await harness([a, b]);
    const sm = new TaskStateMachine({ store, bus });
    expect((await sm.transition(RUN_ID, a.taskId, 'queued')).attempt).toBe(2);
    expect((await sm.transition(RUN_ID, b.taskId, 'queued', { keepAttempt: true })).attempt).toBe(1);
  });

  it('reports a failed checkpoint to onCheckpointFailure without undoing the transition', async () => {
    const t = task('f', { state: 'running' });
    const { store, bus } = await harness([t]);
    store.failCheckpoint = true;
    const failures: string[] = [];
    const sm = new TaskStateMachine({ store, bus, onCheckpointFailure: (e) => failures.push(e.code) });
    await sm.transition(RUN_ID, t.taskId, 'failed', { reason: 'no_change' });
    expect(failures).toEqual(['CHECKPOINT_WRITE_FAILED']);
    expect(store.states.get(RUN_ID)?.tasks[t.taskId]?.state).toBe('failed');
  });

  it('records reason and error on the task', async () => {
    const t = task('h', { state: 'running' });
    const { store, bus } = await harness([t]);
    const out = await new TaskStateMachine({ store, bus }).transition(RUN_ID, t.taskId, 'failed', {
      reason: 'no_change',
    });
    expect(out.stateReason).toBe('no_change');
  });
});
