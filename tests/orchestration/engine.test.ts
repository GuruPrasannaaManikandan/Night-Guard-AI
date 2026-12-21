/**
 * WorkflowEngine with fake stage executors (doc 01 §7: "Engine concurrency and ordering with fake stages").
 * Covers F43 (ready queue, concurrency from timestamps, dependency order), F45 (same-file edges, skip on
 * failed predecessor), F46 (retry then failed, others untouched), F72 (loop + rediscovery), F78 (limits).
 */
import { describe, expect, it } from 'vitest';
import type { Result } from '../../src/contracts/common.js';
import type { ExecutionLimits } from '../../src/contracts/orchestration.js';
import type { Task } from '../../src/contracts/tasks.js';
import type { VerificationResult } from '../../src/contracts/verification.js';
import { makeError, ok } from '../../src/core/errors.js';
import { TaskStateMachine } from '../../src/core/tasks/TaskStateMachine.js';
import type { DiscoverOutput, RepairOutput } from '../../src/core/workflows/techDebtWorkflow.js';
import { AgentFailureHandler } from '../../src/orchestration/AgentFailureHandler.js';
import { AgentStatusTracker } from '../../src/orchestration/AgentStatusTracker.js';
import { HandoffManager } from '../../src/orchestration/HandoffManager.js';
import { TaskDispatcher } from '../../src/orchestration/TaskDispatcher.js';
import { WorkflowEngine } from '../../src/orchestration/WorkflowEngine.js';
import type { EngineStages } from '../../src/orchestration/WorkflowEngine.js';
import { DEFAULT_LIMITS } from '../../src/runtime/limits.js';
import { RUN_ID, harness, session } from '../fakes/fixtures.js';
import { BASE_SHA, REPO_ID, fakeServices, issue, memoryRegistry, retryPolicy } from '../fakes/services.js';
import type { MemoryStateStore } from '../fakes/MemoryStateStore.js';

interface Spec {
  issues: { key: string; file?: string }[][]; // per discovery cycle
  repairMs?: number;
  repairFails?: Record<string, number>; // key → number of failing attempts (retryable)
  repairThrows?: Record<string, number>; // key → number of attempts on which the repair stage THROWS
  verifyThrows?: Record<string, number>; // key → number of attempts on which the verify stage THROWS
  verdicts?: Record<string, ('accepted' | 'rejected')[]>;
  limits?: Partial<ExecutionLimits>;
  dependsOn?: Record<string, string>; // key → prerequisite key (requiredState accepted)
}

async function run(spec: Spec) {
  const h = await harness();
  const svc = fakeServices(h.store);
  const tracker = new AgentStatusTracker({ runId: RUN_ID, store: h.store, bus: h.bus, staleAfterMs: 60_000 });
  await tracker.register(['scout', 'planner', 'repair', 'verifier', 'reporter']);
  for (const a of ['scout', 'planner', 'repair', 'verifier', 'reporter'] as const)
    await tracker.set(a, 'idle');
  let engine: WorkflowEngine | null = null;
  const sm = new TaskStateMachine({
    store: h.store,
    bus: h.bus,
    onCheckpointFailure: (e) => engine?.onCheckpointFailure(e),
  });
  const timeline: { key: string; start: number; end: number; attempt: number }[] = [];
  const keyOf = (t: Task) => t.issueId.replace('sonar:', '');
  let cycle = 0;
  const taskIds: Record<string, string> = {};
  const repairAttempts = new Map<string, number>();
  const verifyCalls = new Map<string, number>();

  const stages: EngineStages = {
    discover: {
      async run(input): Promise<Result<DiscoverOutput>> {
        const list = spec.issues[cycle++] ?? [];
        const plans = list.map(({ key, file }) => {
          const i = issue(key, file);
          const r = svc.planner.plan({
            runId: RUN_ID,
            repositoryId: REPO_ID,
            baseSha: BASE_SHA,
            discoveryTaskId: input.discoveryTaskId,
            issue: i,
            risk: svc.risk.assess(i, {} as never),
            prioritised: {
              issueId: i.issueId,
              score: 100 - list.indexOf(list.find((x) => x.key === key) as never),
              rank: 1,
              rationale: '',
              queue: 'executable',
            },
            scan: {} as never,
            maxAttempts: input.maxAttempts,
          });
          if (!r.ok) throw new Error('plan');
          taskIds[key] = r.value.task.taskId;
          return r.value;
        });
        for (const p of plans) {
          const pre = spec.dependsOn?.[keyOf(p.task)];
          if (pre && taskIds[pre])
            p.task.dependsOn.push({
              taskId: taskIds[pre] as string,
              reason: 'explicit',
              requiredState: 'accepted',
            });
        }
        return ok({
          scout: {
            context: {
              repositoryId: REPO_ID,
              rootPath: '/r',
              gitDir: '/r/.git',
              remotes: [],
              connectedAt: new Date().toISOString(),
            },
            branches: {
              current: 'main',
              detached: false,
              headSha: BASE_SHA,
              defaultBranch: 'main',
              defaultBranchSha: BASE_SHA,
              protectedBranches: ['main'],
              localBranches: [],
              repairBranches: [],
              source: 'config',
            },
            scan: {
              rootPath: '/r',
              scannedAt: new Date().toISOString(),
              files: [{ path: 'a', sizeBytes: 1 }],
              manifests: [],
              projectTypes: [],
              detectedCommands: {},
              warnings: [],
              truncated: false,
            },
          },
          planner: {
            plans,
            reviewOnly: [],
            meta: {
              total: plans.length,
              fetched: plans.length,
              complete: true,
              pages: 1,
              retrievedAt: new Date().toISOString(),
            },
            issues: list.map(({ key, file }) => issue(key, file)),
            rejectedPlans: [],
          },
          handoffChain: ['scout', 'planner'],
          plannerHandoff: 'omega',
          omegaRunIds: ['r1'],
        });
      },
    },
    repair: {
      async run({ task }, ctx): Promise<Result<RepairOutput>> {
        const key = keyOf(task);
        const start = Date.now();
        await new Promise((r) => setTimeout(r, spec.repairMs ?? 20));
        const n = (repairAttempts.get(key) ?? 0) + 1;
        repairAttempts.set(key, n);
        timeline.push({ key, start, end: Date.now(), attempt: task.attempt });
        if (n <= (spec.repairThrows?.[key] ?? 0)) throw new Error(`repair stage crashed for ${key}`);
        if (ctx.signal.aborted)
          return { ok: false, error: makeError('TIRION_INTERRUPTED', 'aborted', 't', 'r') };
        if (n <= (spec.repairFails?.[key] ?? 0))
          return { ok: false, error: makeError('TIRION_CONNECTION_LOST', 'lost', 't', 'r') };
        return ok({
          execution: {
            executionId: ctx.executionId,
            taskId: task.taskId,
            runId: RUN_ID,
            attempt: task.attempt,
            promptId: 'p',
            status: 'succeeded',
            changeSet: { files: [{ path: 'a', status: 'M' }], diffStat: '', patchPath: '' },
            startedAt: new Date().toISOString(),
          },
          workspace: {
            path: '/w',
            branch: `nightguard/${key}`,
            baseSha: BASE_SHA,
            createdAt: new Date().toISOString(),
          },
          subagentSessionId: 's',
        });
      },
    },
    verify: {
      async run({ execution }, ctx): Promise<Result<VerificationResult>> {
        const key = Object.entries(taskIds).find(([, id]) => id === execution.taskId)?.[0] as string;
        const n = verifyCalls.get(key) ?? 0;
        verifyCalls.set(key, n + 1);
        if (n < (spec.verifyThrows?.[key] ?? 0)) throw new Error(`verify stage crashed for ${key}`);
        const decision = spec.verdicts?.[key]?.[n] ?? 'accepted';
        return ok({
          taskId: execution.taskId,
          executionId: ctx.executionId,
          revision: 'r',
          decision,
          reasons: decision === 'rejected' ? ['tests_failed'] : [],
          evidence: {} as never,
          decidedAt: new Date().toISOString(),
        });
      },
    },
    publish: { run: async ({ task }) => svc.prs.createForAcceptedTask(task, {} as never) },
    report: { run: async () => ok({ paths: ['report.md'] }) },
  };
  const limits: ExecutionLimits = { ...DEFAULT_LIMITS, stopWhenIdle: true, ...spec.limits };
  engine = new WorkflowEngine({
    runId: RUN_ID,
    limits,
    store: h.store,
    bus: h.bus,
    sm,
    tracker,
    dispatcher: new TaskDispatcher({ runId: RUN_ID, sm, tracker, bus: h.bus }),
    handoffs: new HandoffManager({ runId: RUN_ID, bus: h.bus, store: h.store }),
    failures: new AgentFailureHandler({ runId: RUN_ID, sm, retry: retryPolicy, bus: h.bus }),
    registry: memoryRegistry(h.store),
    stages,
    discoverInputs: { repositoryPath: '/r', exclude: [] },
    tickMs: 20,
    shutdownGraceMs: 2_000,
  });
  return { ...h, engine, timeline, taskIds, svc, tasks: () => h.store.states.get(RUN_ID)?.tasks ?? {} };
}

const stateOf = (store: MemoryStateStore, id: string | undefined) =>
  store.states.get(RUN_ID)?.tasks[id as string];

describe('F43 Execution Coordination', () => {
  it('with maxConcurrentTasks 2, at most 2 tasks overlap (asserted from timestamps)', async () => {
    const r = await run({
      issues: [[{ key: 'A' }, { key: 'B' }, { key: 'C' }, { key: 'D' }]],
      repairMs: 60,
      limits: { maxConcurrentTasks: 2 },
    });
    const out = await r.engine.start(session());
    expect(out.state).toBe('completed');
    for (const t of r.timeline) {
      const overlapping = r.timeline.filter((o) => o.start < t.end && o.end > t.start).length;
      expect(overlapping).toBeLessThanOrEqual(2);
    }
    expect(r.engine.peakConcurrency).toBe(2);
    expect(Object.values(r.tasks()).every((t) => t.state === 'accepted')).toBe(true);
    expect(r.store.eventsOf('task.started')).toHaveLength(4);
    expect(r.store.eventsOf('task.finished')).toHaveLength(4);
  });

  it('a dependent task starts only after its predecessor finished', async () => {
    const r = await run({
      issues: [[{ key: 'A' }, { key: 'B' }]],
      dependsOn: { B: 'A' },
      limits: { maxConcurrentTasks: 3 },
    });
    await r.engine.start(session());
    const a = r.timeline.find((t) => t.key === 'A');
    const b = r.timeline.find((t) => t.key === 'B');
    expect(b && a && b.start >= a.end).toBe(true);
  });

  it('tasks sharing a file get a same_file edge and run one after the other (F45)', async () => {
    const r = await run({
      issues: [
        [
          { key: 'A', file: 'src/x.ts' },
          { key: 'B', file: 'src/x.ts' },
        ],
      ],
      limits: { maxConcurrentTasks: 3 },
    });
    await r.engine.start(session());
    const b = stateOf(r.store, r.taskIds.B);
    expect(b?.dependsOn).toEqual([{ taskId: r.taskIds.A, reason: 'same_file', requiredState: 'terminal' }]);
    const [first, second] = r.timeline;
    expect(second && first && second.start >= first.end).toBe(true);
  });
});

describe('F45 failed predecessor / F46 failure handling', () => {
  it('a failing task is retried up to the limit then failed; its dependent is skipped; others untouched', async () => {
    const r = await run({
      issues: [[{ key: 'A' }, { key: 'B' }, { key: 'C' }]],
      repairFails: { A: 5 },
      dependsOn: { B: 'A' },
      limits: { maxAttempts: 2 },
    });
    const out = await r.engine.start(session());
    expect(out.state).toBe('completed');
    const a = stateOf(r.store, r.taskIds.A);
    expect(a).toMatchObject({ state: 'failed', attempt: 2, stateReason: 'retries_exhausted' });
    expect(stateOf(r.store, r.taskIds.B)).toMatchObject({
      state: 'skipped',
      stateReason: 'DEPENDENCY_FAILED',
    });
    expect(stateOf(r.store, r.taskIds.C)).toMatchObject({ state: 'accepted', attempt: 1 });
    expect(r.store.eventsOf('agent.failed').filter((e) => e.taskId === r.taskIds.A)).toHaveLength(2);
    expect(r.timeline.filter((t) => t.key === 'A').map((t) => t.attempt)).toEqual([1, 2]);
  });

  it('rejected verification is retried and can then be accepted; PR is created only after accepted', async () => {
    const r = await run({ issues: [[{ key: 'A' }]], verdicts: { A: ['rejected', 'accepted'] } });
    await r.engine.start(session());
    expect(stateOf(r.store, r.taskIds.A)).toMatchObject({ state: 'accepted', attempt: 2 });
    expect(stateOf(r.store, r.taskIds.A)?.pullRequest?.number).toBe(7);
    const toStates = r.store
      .eventsOf('task.state_changed')
      .filter((e) => e.taskId === r.taskIds.A)
      .map((e) => e.data.to);
    expect(toStates).toEqual([
      'assigned',
      'running',
      'verifying',
      'rejected',
      'retry_pending',
      'queued',
      'assigned',
      'running',
      'verifying',
      'accepted',
    ]);
  });

  it('rejected on the last attempt ⇒ failed(retries_exhausted), never a PR', async () => {
    const r = await run({ issues: [[{ key: 'A' }]], verdicts: { A: ['rejected', 'rejected'] } });
    await r.engine.start(session());
    expect(stateOf(r.store, r.taskIds.A)).toMatchObject({
      state: 'failed',
      stateReason: 'retries_exhausted',
    });
    expect(r.svc.calls.some((c) => c.startsWith('pr:'))).toBe(false);
  });
});

describe('F72 / F78 loop and limits', () => {
  it('maxTasksPerRun bounds the run and emits limit.exceeded', async () => {
    const r = await run({
      issues: [[{ key: 'A' }, { key: 'B' }, { key: 'C' }]],
      limits: { maxTasksPerRun: 2 },
    });
    const out = await r.engine.start(session());
    expect(out.state).toBe('completed');
    expect(r.timeline).toHaveLength(2);
    expect(r.store.eventsOf('limit.exceeded').map((e) => e.data.limit)).toContain('maxTasksPerRun');
    expect(Object.values(r.tasks()).filter((t) => t.state === 'queued')).toHaveLength(1);
  });

  it('maxDurationMinutes stops the run: running work is interrupted and limit.exceeded emitted', async () => {
    const r = await run({ issues: [[{ key: 'A' }]], repairMs: 400, limits: { maxDurationMinutes: 1 } });
    const s = session();
    s.startedAt = new Date(Date.now() - 60_000 + 150).toISOString(); // deadline 150 ms from now
    const out = await r.engine.start(s);
    expect(out.state).toBe('completed');
    expect(out.reason).toBe('max_duration');
    expect(r.store.eventsOf('limit.exceeded').map((e) => e.data.limit)).toContain('maxDurationMinutes');
    expect(stateOf(r.store, r.taskIds.A)?.state).toBe('interrupted');
  });

  it('rediscovers on schedule while not idle-stopping and links duplicates (D1 cycles)', async () => {
    const r = await run({
      issues: [[{ key: 'A' }], [{ key: 'A' }, { key: 'B' }]],
      repairMs: 10,
      limits: { stopWhenIdle: false, rediscoverEveryMinutes: 1 / 600, maxDurationMinutes: 1 },
    });
    const s = session();
    s.startedAt = new Date(Date.now() - 60_000 + 600).toISOString();
    await r.engine.start(s);
    const cycles = Object.values(r.store.states.get(RUN_ID)?.discoveries ?? {});
    expect(cycles.length).toBeGreaterThanOrEqual(2);
    expect(cycles[0]?.createdTaskIds).toEqual([r.taskIds.A]);
    expect(cycles[1]?.linkedTaskIds).toEqual([r.taskIds.A]);
    expect(cycles[1]?.createdTaskIds).toEqual([r.taskIds.B]);
    expect(stateOf(r.store, r.taskIds.B)?.state).toBe('accepted');
  });

  it('requestStop interrupts active work, flushes, checkpoints shutdown and emits session.stopped', async () => {
    const r = await run({ issues: [[{ key: 'A' }]], repairMs: 300 });
    const done = r.engine.start(session());
    await new Promise((res) => setTimeout(res, 100));
    await r.engine.requestStop('SIGTERM');
    const out = await done;
    expect(out).toEqual({ state: 'stopped', reason: 'SIGTERM' });
    expect(stateOf(r.store, r.taskIds.A)?.state).toBe('interrupted');
    expect(r.store.flushed).toBe(1);
    expect(r.store.checkpoints.at(-1)?.reason).toBe('shutdown');
    expect(r.store.eventsOf('session.stopped')).toHaveLength(1);
    expect(r.store.states.get(RUN_ID)?.session.state).toBe('stopped');
  });

  it('handoff chain events exist for scout→planner→repair→verifier→reporter', async () => {
    const r = await run({ issues: [[{ key: 'A' }]] });
    await r.engine.start(session());
    const pairs = r.store.eventsOf('task.handoff').map((e) => `${String(e.data.from)}>${String(e.data.to)}`);
    expect(pairs).toEqual(['scout>planner', 'planner>repair', 'repair>verifier', 'verifier>reporter']);
    const forTask = r.store.eventsOf('task.handoff').filter((e) => e.taskId === r.taskIds.A);
    expect(forTask).toHaveLength(3);
  });

  it('a failed checkpoint pauses dispatch until checkpoints succeed again (D7)', async () => {
    const r = await run({ issues: [[{ key: 'A' }, { key: 'B' }]], limits: { maxConcurrentTasks: 1 } });
    // Checkpoints start failing right after discovery registered the tasks (handoff checkpoints during
    // discovery must succeed, otherwise the handoff itself fails with HANDOFF_FAILED).
    r.bus.subscribe((e) => {
      if (e.type === 'discovery.completed') {
        r.store.failCheckpoint = true;
        r.engine.onCheckpointFailure(makeError('CHECKPOINT_WRITE_FAILED', 'disk', 'x', 'y'));
      }
    });
    const done = r.engine.start(session());
    await new Promise((res) => setTimeout(res, 120));
    expect(r.timeline).toHaveLength(0);
    r.store.failCheckpoint = false;
    await done;
    expect(r.timeline).toHaveLength(2);
  });
});

describe('F46 regression: a stage that THROWS never leaves its task stuck', () => {
  const ACTIVE = ['assigned', 'running', 'verifying'];

  it('repair throws on every attempt ⇒ retried up to the limit, then failed; others unaffected', async () => {
    const r = await run({
      issues: [[{ key: 'A' }, { key: 'B' }, { key: 'C' }]],
      repairThrows: { A: 99 },
      dependsOn: { B: 'A' },
      limits: { maxAttempts: 2 },
    });
    const out = await r.engine.start(session());
    expect(out.state).toBe('completed');
    expect(stateOf(r.store, r.taskIds.A)).toMatchObject({
      state: 'failed',
      attempt: 2,
      stateReason: 'retries_exhausted',
    });
    expect(stateOf(r.store, r.taskIds.B)).toMatchObject({
      state: 'skipped',
      stateReason: 'DEPENDENCY_FAILED',
    });
    expect(stateOf(r.store, r.taskIds.C)).toMatchObject({ state: 'accepted', attempt: 1 });
    const failures = r.store.eventsOf('agent.failed').filter((e) => e.taskId === r.taskIds.A);
    expect(failures).toHaveLength(2);
    expect(failures[0]?.error).toMatchObject({
      code: 'AGENT_RUN_FAILED',
      details: { thrown: true, stage: 'repair' },
    });
    expect(failures[0]?.error?.message).toContain('repair stage crashed for A');
    expect(r.store.eventsOf('retry.exhausted').filter((e) => e.taskId === r.taskIds.A)).toHaveLength(1);
    expect(Object.values(r.tasks()).some((t) => ACTIVE.includes(t.state))).toBe(false);
  });

  it('repair throws once ⇒ retried and then accepted on attempt 2', async () => {
    const r = await run({ issues: [[{ key: 'A' }]], repairThrows: { A: 1 } });
    await r.engine.start(session());
    expect(stateOf(r.store, r.taskIds.A)).toMatchObject({ state: 'accepted', attempt: 2 });
    const toStates = r.store
      .eventsOf('task.state_changed')
      .filter((e) => e.taskId === r.taskIds.A)
      .map((e) => e.data.to);
    expect(toStates.slice(0, 4)).toEqual(['assigned', 'running', 'retry_pending', 'queued']);
  });

  it('verify throws ⇒ verifying → retry_pending, then failed via retry_pending when exhausted', async () => {
    const r = await run({
      issues: [[{ key: 'A' }, { key: 'C' }]],
      verifyThrows: { A: 99 },
      limits: { maxAttempts: 2 },
    });
    await r.engine.start(session());
    expect(stateOf(r.store, r.taskIds.A)).toMatchObject({
      state: 'failed',
      attempt: 2,
      stateReason: 'retries_exhausted',
    });
    expect(stateOf(r.store, r.taskIds.C)).toMatchObject({ state: 'accepted', attempt: 1 });
    const toStates = r.store
      .eventsOf('task.state_changed')
      .filter((e) => e.taskId === r.taskIds.A)
      .map((e) => e.data.to);
    expect(toStates.slice(-3)).toEqual(['verifying', 'retry_pending', 'failed']);
    const failure = r.store.eventsOf('agent.failed').find((e) => e.taskId === r.taskIds.A);
    expect(failure).toMatchObject({ agentId: 'verifier', error: { details: { stage: 'verify' } } });
  });

  it('an exception outside the stage executors (persistence error while running) is recovered too', async () => {
    const r = await run({ issues: [[{ key: 'A' }]] });
    const original = r.store.appendHistory.bind(r.store);
    let calls = 0;
    r.store.appendHistory = async (rec) => {
      if (++calls === 1) throw new Error('history write failed');
      return original(rec);
    };
    await r.engine.start(session());
    expect(stateOf(r.store, r.taskIds.A)).toMatchObject({ state: 'accepted', attempt: 2 });
    const failure = r.store.eventsOf('agent.failed').find((e) => e.taskId === r.taskIds.A);
    expect(failure?.error?.message).toContain('history write failed');
  });

  it('a stage that throws during shutdown ends interrupted, not failed', async () => {
    const r = await run({ issues: [[{ key: 'A' }]], repairMs: 200, repairThrows: { A: 99 } });
    const done = r.engine.start(session());
    await new Promise((res) => setTimeout(res, 50));
    await r.engine.requestStop('SIGTERM');
    await done;
    expect(stateOf(r.store, r.taskIds.A)?.state).toBe('interrupted');
  });
});
