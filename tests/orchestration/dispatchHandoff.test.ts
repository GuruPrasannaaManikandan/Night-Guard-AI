import { describe, expect, it } from 'vitest';
import { discoveryTaskIdOf, executionIdOf } from '../../src/contracts/ids.js';
import { makeError } from '../../src/core/errors.js';
import { TaskStateMachine } from '../../src/core/tasks/TaskStateMachine.js';
import { AgentFailureHandler } from '../../src/orchestration/AgentFailureHandler.js';
import { AgentStatusTracker } from '../../src/orchestration/AgentStatusTracker.js';
import { HandoffManager } from '../../src/orchestration/HandoffManager.js';
import { TaskDispatcher } from '../../src/orchestration/TaskDispatcher.js';
import { RUN_ID, harness, task } from '../fakes/fixtures.js';
import { retryPolicy } from '../fakes/services.js';

async function setup(tasks = [task('A')]) {
  const h = await harness(tasks);
  const tracker = new AgentStatusTracker({ runId: RUN_ID, store: h.store, bus: h.bus, staleAfterMs: 60_000 });
  const sm = new TaskStateMachine({ store: h.store, bus: h.bus });
  return { ...h, tracker, sm, dispatcher: new TaskDispatcher({ runId: RUN_ID, sm, tracker, bus: h.bus }) };
}

describe('F40 TaskDispatcher', () => {
  it('routes plan / repair / verify to planner / repair / verifier for every task kind', async () => {
    const { dispatcher } = await setup();
    for (const kind of ['sonar_issue', 'pr_failure', 'flaky_test', 'dependency_update'] as const) {
      expect(dispatcher.agentFor(kind, 'plan')).toBe('planner');
      expect(dispatcher.agentFor(kind, 'repair')).toBe('repair');
      expect(dispatcher.agentFor(kind, 'verify')).toBe('verifier');
    }
  });

  it('assigns an available agent: queued → assigned, task.assigned with agent and execution id', async () => {
    const t = task('A');
    const { dispatcher, tracker, store } = await setup([t]);
    await tracker.register(['repair']);
    await tracker.set('repair', 'idle');
    const r = await dispatcher.dispatch(t, 'repair');
    expect(r.ok).toBe(true);
    if (r.ok)
      expect(r.value).toMatchObject({
        agentId: 'repair',
        role: 'Repair',
        executionId: executionIdOf(t.taskId, 1, 'repair'),
      });
    expect(store.states.get(RUN_ID)?.tasks[t.taskId]?.state).toBe('assigned');
    expect(store.eventsOf('task.assigned')[0]).toMatchObject({ agentId: 'repair', taskId: t.taskId });
  });

  it('unregistered, failed or stale agent ⇒ AGENT_UNAVAILABLE and the task stays queued', async () => {
    const t = task('A');
    const { dispatcher, tracker, store } = await setup([t]);
    let r = await dispatcher.dispatch(t, 'repair');
    expect(!r.ok && r.error.code).toBe('AGENT_UNAVAILABLE');
    await tracker.register(['repair']);
    await tracker.set('repair', 'failed', { error: makeError('OMEGA_INIT_FAILED', 'x', 'y', 'z') });
    r = await dispatcher.dispatch(t, 'repair');
    expect(!r.ok && r.error.code).toBe('AGENT_UNAVAILABLE');
    expect(store.states.get(RUN_ID)?.tasks[t.taskId]?.state).toBe('queued');
    expect(store.eventsOf('task.assigned')).toHaveLength(0);
  });
});

describe('F40 TaskDispatcher — verify stage', () => {
  async function ready(t = task('V', { state: 'running' })) {
    const h = await setup([t]);
    await h.tracker.register(['verifier']);
    await h.tracker.set('verifier', 'idle');
    return { ...h, t };
  }

  it('dispatches the verifier for a running task: task.assigned, no state change, omegaRunId bound later', async () => {
    const { dispatcher, store, t } = await ready();
    const r = await dispatcher.dispatch(t, 'verify');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toMatchObject({
      agentId: 'verifier',
      role: 'Verification',
      stage: 'verify',
      executionId: executionIdOf(t.taskId, 1, 'verify'),
    });
    expect(r.value.omegaRunId).toBeUndefined();
    expect(store.states.get(RUN_ID)?.tasks[t.taskId]?.state).toBe('running');
    expect(store.eventsOf('task.state_changed')).toHaveLength(0);
    expect(store.eventsOf('task.assigned')[0]).toMatchObject({
      agentId: 'verifier',
      taskId: t.taskId,
      data: { stage: 'verify', role: 'Verification' },
    });
    const bound = dispatcher.bindOmegaRun(r.value, 'run_123');
    expect(bound.omegaRunId).toBe('run_123');
    expect(r.value.omegaRunId).toBeUndefined(); // the original assignment is not mutated
    expect(dispatcher.bindOmegaRun(r.value, '').omegaRunId).toBeUndefined();
  });

  it('unavailable verifier (unregistered, failed, stale) ⇒ AGENT_UNAVAILABLE, no event, state unchanged', async () => {
    const t = task('V', { state: 'running' });
    const h = await setup([t]);
    let r = await h.dispatcher.dispatch(t, 'verify');
    expect(!r.ok && r.error.code).toBe('AGENT_UNAVAILABLE');
    await h.tracker.register(['verifier']);
    await h.tracker.set('verifier', 'failed', { error: makeError('OMEGA_INIT_FAILED', 'x', 'y', 'z') });
    r = await h.dispatcher.dispatch(t, 'verify');
    expect(!r.ok && r.error.code).toBe('AGENT_UNAVAILABLE');
    expect(!r.ok && r.error.details).toMatchObject({
      agentId: 'verifier',
      status: 'failed',
      stage: 'verify',
    });

    let now = new Date('2026-12-22T01:00:00.000Z');
    const stale = await setup([t]);
    const tracker = new AgentStatusTracker({
      runId: RUN_ID,
      store: stale.store,
      bus: stale.bus,
      staleAfterMs: 60_000,
      now: () => now,
    });
    await tracker.register(['verifier']);
    await tracker.set('verifier', 'idle');
    now = new Date(now.getTime() + 61_000);
    const d = new TaskDispatcher({ runId: RUN_ID, sm: stale.sm, tracker, bus: stale.bus });
    const s = await d.dispatch(t, 'verify');
    expect(!s.ok && s.error.details).toMatchObject({ status: 'stale' });

    for (const st of [h.store, stale.store]) {
      expect(st.eventsOf('task.assigned')).toHaveLength(0);
      expect(st.states.get(RUN_ID)?.tasks[t.taskId]?.state).toBe('running');
    }
  });

  it('dispatch in the wrong state ⇒ ILLEGAL_STATE, nothing emitted or changed', async () => {
    const cases = [
      { t: task('Q'), stage: 'verify' as const }, // verify before repair
      { t: task('W', { state: 'verifying' }), stage: 'verify' as const }, // already verifying
      { t: task('R', { state: 'running' }), stage: 'repair' as const }, // repair while running
    ];
    for (const c of cases) {
      const h = await ready(c.t);
      await h.tracker.register(['repair']);
      await h.tracker.set('repair', 'idle');
      const r = await h.dispatcher.dispatch(c.t, c.stage);
      expect(!r.ok && r.error.code).toBe('ILLEGAL_STATE');
      expect(h.store.eventsOf('task.assigned')).toHaveLength(0);
      expect(h.store.states.get(RUN_ID)?.tasks[c.t.taskId]?.state).toBe(c.t.state);
    }
  });
});

describe('F41 / F42 HandoffManager', () => {
  const dt = discoveryTaskIdOf(RUN_ID, 1);
  const exec = executionIdOf(dt, 1, 'discover');
  const scoutPayload = {
    context: { repositoryId: 'abcdef123456', rootPath: '/r' },
    branches: { defaultBranch: 'main', defaultBranchSha: 'b' },
    scan: { files: [{ path: 'a' }] },
  };

  async function hm() {
    const h = await harness();
    const handoffs = new HandoffManager({ runId: RUN_ID, bus: h.bus, store: h.store });
    handoffs.openExecution(exec);
    return { ...h, handoffs };
  }

  it('persists agent.message with sender, recipient, taskId and type; handoff stores output and checkpoints', async () => {
    const { handoffs, store } = await hm();
    const m = await handoffs.send({
      runId: RUN_ID,
      taskId: dt,
      correlationId: exec,
      from: 'scout',
      to: 'planner',
      type: 'stage_output',
      payload: scoutPayload,
    });
    expect(m.ok).toBe(true);
    if (!m.ok) return;
    const ev = store.eventsOf('agent.message')[0];
    expect(ev).toMatchObject({ taskId: dt, data: { from: 'scout', to: 'planner', type: 'stage_output' } });
    const h = await handoffs.handoff(m.value, 'omega');
    expect(h.ok).toBe(true);
    if (!h.ok) return;
    expect(h.value.outputRef).toBe(`runs/${RUN_ID}/stage-outputs/${exec}.json`);
    expect(store.artifacts.get(h.value.outputRef)).toMatchObject({ messageId: m.value.messageId });
    expect(store.eventsOf('task.handoff')[0]?.data).toMatchObject({
      from: 'scout',
      to: 'planner',
      via: 'omega',
    });
    expect(store.checkpoints).toHaveLength(1);
    const ack = await handoffs.ack(h.value, RUN_ID, executionIdOf(dt, 1, 'plan'));
    expect(ack.ok && ack.value.type).toBe('ack');
  });

  it('invalid envelope, unknown correlationId or bad payload ⇒ AGENT_MESSAGE_INVALID + agent.message_rejected', async () => {
    const { handoffs, store } = await hm();
    const bad = [
      {
        runId: RUN_ID,
        taskId: 'task-1',
        correlationId: exec,
        from: 'scout',
        to: 'planner',
        type: 'stage_output',
        payload: scoutPayload,
      },
      {
        runId: RUN_ID,
        taskId: dt,
        correlationId: executionIdOf(dt, 9, 'discover'),
        from: 'scout',
        to: 'planner',
        type: 'stage_output',
        payload: scoutPayload,
      },
      {
        runId: RUN_ID,
        taskId: dt,
        correlationId: exec,
        from: 'scout',
        to: 'planner',
        type: 'stage_output',
        payload: { scan: {} },
      },
      {
        runId: RUN_ID,
        taskId: dt,
        correlationId: exec,
        from: 'nobody',
        to: 'planner',
        type: 'stage_output',
        payload: scoutPayload,
      },
    ];
    for (const b of bad) {
      const r = await handoffs.send(b as never);
      expect(!r.ok && r.error.code).toBe('AGENT_MESSAGE_INVALID');
    }
    expect(store.eventsOf('agent.message_rejected')).toHaveLength(4);
    expect(store.eventsOf('agent.message')).toHaveLength(0);
  });

  it('persistence failure ⇒ HANDOFF_FAILED + task.handoff_failed, task state untouched', async () => {
    const t = task('A', { state: 'running' });
    const h = await harness([t]);
    const handoffs = new HandoffManager({ runId: RUN_ID, bus: h.bus, store: h.store });
    const rexec = executionIdOf(t.taskId, 1, 'repair');
    handoffs.openExecution(rexec);
    const m = await handoffs.send({
      runId: RUN_ID,
      taskId: t.taskId,
      correlationId: rexec,
      from: 'repair',
      to: 'verifier',
      type: 'stage_output',
      payload: { execution: { executionId: rexec, taskId: t.taskId, status: 'succeeded' } },
    });
    if (!m.ok) throw new Error('send failed');
    h.store.failArtifact = true;
    const r = await handoffs.handoff(m.value);
    expect(!r.ok && r.error.code).toBe('HANDOFF_FAILED');
    expect(h.store.eventsOf('task.handoff_failed')).toHaveLength(1);
    expect(h.store.eventsOf('task.handoff')).toHaveLength(0);
    expect(h.store.states.get(RUN_ID)?.tasks[t.taskId]?.state).toBe('running');
    h.store.failArtifact = false;
    h.store.failCheckpoint = true;
    const r2 = await handoffs.handoff(m.value);
    expect(!r2.ok && r2.error.code).toBe('HANDOFF_FAILED');
  });
});

describe('F46 AgentFailureHandler', () => {
  it('retryable error with attempts left ⇒ agent.failed + retry_pending; exhausted ⇒ failed(retries_exhausted)', async () => {
    const a = task('A', { state: 'running', attempt: 1, maxAttempts: 2 });
    const b = task('B', { state: 'running', attempt: 2, maxAttempts: 2 });
    const done = task('C', { state: 'accepted', attempt: 1 });
    const h = await harness([a, b, done]);
    const sm = new TaskStateMachine({ store: h.store, bus: h.bus });
    const handler = new AgentFailureHandler({ runId: RUN_ID, sm, retry: retryPolicy, bus: h.bus });
    const err = makeError('TIRION_CONNECTION_LOST', 'lost', 'x', 'y');
    expect((await handler.handle(a, err, 'repair', 'repair')).state).toBe('retry_pending');
    expect((await handler.handle(b, err, 'repair', 'repair')).state).toBe('failed');
    const s = h.store.states.get(RUN_ID);
    expect(s?.tasks[b.taskId]?.stateReason).toBe('retries_exhausted');
    expect(s?.tasks[done.taskId]).toMatchObject({ state: 'accepted', attempt: 1 }); // untouched
    expect(h.store.eventsOf('agent.failed')).toHaveLength(2);
    expect(h.store.eventsOf('retry.exhausted')).toHaveLength(1);
  });

  it('infrastructure failure during verify with no retry left ends failed via retry_pending (legal §9 path)', async () => {
    const t = task('V', { state: 'verifying', attempt: 2, maxAttempts: 2 });
    const h = await harness([t]);
    const sm = new TaskStateMachine({ store: h.store, bus: h.bus });
    const out = await new AgentFailureHandler({ runId: RUN_ID, sm, retry: retryPolicy, bus: h.bus }).handle(
      t,
      makeError('SONAR_UNAVAILABLE', 'down', 'x', 'y'),
      'verify',
      'verifier',
    );
    expect(out.state).toBe('failed');
    expect(h.store.eventsOf('task.state_changed').map((e) => e.data.to)).toEqual(['retry_pending', 'failed']);
  });

  it('non-retryable error ⇒ failed immediately', async () => {
    const t = task('N', { state: 'running' });
    const h = await harness([t]);
    const sm = new TaskStateMachine({ store: h.store, bus: h.bus });
    const out = await new AgentFailureHandler({ runId: RUN_ID, sm, retry: retryPolicy, bus: h.bus }).handle(
      t,
      makeError('TIRION_PERMISSION_DENIED', 'ask', 'x', 'y'),
      'repair',
      'repair',
    );
    expect(out.state).toBe('failed');
  });
});
