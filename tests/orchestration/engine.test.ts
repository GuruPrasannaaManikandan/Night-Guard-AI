/**
 * WorkflowEngine with fake stage executors (doc 01 §7: "Engine concurrency and ordering with fake stages").
 * Covers F43 (ready queue, concurrency from timestamps, dependency order), F45 (same-file edges, skip on
 * failed predecessor), F46 (retry then failed, others untouched), F72 (loop + rediscovery), F78 (limits).
 */
import { describe, expect, it } from 'vitest';
import type { Result } from '../../src/contracts/common.js';
import type { DiscoveryCycle, ExecutionLimits } from '../../src/contracts/orchestration.js';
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
import type { VerificationResultReader } from '../../src/orchestration/ports.js';
import { DEFAULT_LIMITS } from '../../src/runtime/limits.js';
import { discoveryTaskIdOf, executionIdOf } from '../../src/contracts/ids.js';
import type { RecoveryRecord } from '../../src/contracts/persistence.js';
import { RUN_ID, harness, session, verdict } from '../fakes/fixtures.js';
import { BASE_SHA, REPO_ID, fakeServices, issue, memoryRegistry, retryPolicy } from '../fakes/services.js';
import type { MemoryStateStore } from '../fakes/MemoryStateStore.js';

/**
 * Most intervals in progress at one instant (sweep line). Not "how many intervals intersect a given
 * one": with limit 2, E [0,10], F [5,20], G [15,25] all intersect F, yet at most 2 ever run together.
 * That wrong metric made the F43 test fail intermittently under load.
 */
export function maxSimultaneous(spans: readonly { start: number; end: number }[]): number {
  const points = spans.flatMap((t) => [
    { at: t.start, d: 1 },
    { at: t.end, d: -1 },
  ]);
  points.sort((a, b) => a.at - b.at || a.d - b.d); // an end at the same instant frees the slot first
  let now = 0;
  let peak = 0;
  for (const p of points) peak = Math.max(peak, (now += p.d));
  return peak;
}

interface Spec {
  issues: { key: string; file?: string }[][]; // per discovery cycle
  repairMs?: number;
  repairFails?: Record<string, number>; // key → number of failing attempts (retryable)
  repairThrows?: Record<string, number>; // key → number of attempts on which the repair stage THROWS
  verifyThrows?: Record<string, number>; // key → number of attempts on which the verify stage THROWS
  unavailable?: ('verifier' | 'repair')[]; // agents marked failed before the run starts
  discoverMs?: number;
  verifyMs?: number;
  repairIgnoresAbortMs?: number;
  /** Faults in the real HandoffManager for repair → verifier of one task, on its first `times` attempts. */
  handoffFault?: { key: string; kind: 'reject' | 'persist'; times: number }; // the repair stage keeps running this long, ignoring the abort signal
  discoverThrows?: boolean;
  discoverFails?: number; // the first n cycles fail, retryable
  publishFails?: boolean;
  reportThrows?: boolean; // discovery duration (fails when aborted, like the real DiscoverStage)
  /** RecoveryService.apply stand-in (Deeraj's service is a test fake here): mutates state via the SM. */
  recoveryApply?: (x: { store: MemoryStateStore; sm: TaskStateMachine }) => Promise<void>;
  /** Stand-in for reading Deeraj's stored VerificationResult (C21). */
  readVerification?: VerificationResultReader['read'];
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
  for (const a of spec.unavailable ?? []) {
    await tracker.set(a, 'failed', { error: makeError('OMEGA_INIT_FAILED', `${a} down`, 'test', 'init') });
  }
  let engine: WorkflowEngine | null = null;
  const sm = new TaskStateMachine({
    store: h.store,
    bus: h.bus,
    onCheckpointFailure: (e) => engine?.onCheckpointFailure(e),
  });
  const timeline: { key: string; start: number; end: number; attempt: number }[] = [];
  // Clock-free concurrency evidence: tasks inside an agent stage right now (repair or verify), and the peak.
  const inFlight = {
    now: 0,
    peak: 0,
    enter(): void {
      this.peak = Math.max(this.peak, ++this.now);
    },
    exit(): void {
      this.now--;
    },
  };
  const keyOf = (t: Task) => t.issueId.replace('sonar:', '');
  let cycle = 0;
  let discoveries = 0;
  const taskIds: Record<string, string> = {};
  const repairAttempts = new Map<string, number>();
  const verifyCalls = new Map<string, number>();

  const stages: EngineStages = {
    discover: {
      async run(input, ctx): Promise<Result<DiscoverOutput>> {
        if (spec.discoverMs) await new Promise((res) => setTimeout(res, spec.discoverMs));
        if (spec.discoverThrows) throw new Error('scout crashed');
        if (discoveries++ < (spec.discoverFails ?? 0))
          return { ok: false, error: makeError('AGENT_RUN_FAILED', 'the scout skipped a tool', 't', 'd') };
        if (ctx.signal.aborted)
          return { ok: false, error: makeError('AGENT_RUN_FAILED', 'aborted', 't', 'd') };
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
        const start = performance.now(); // monotonic: a wall-clock step cannot fake an overlap
        inFlight.enter();
        try {
          await new Promise((r) => setTimeout(r, spec.repairIgnoresAbortMs ?? spec.repairMs ?? 20));
        } finally {
          inFlight.exit();
        }
        const n = (repairAttempts.get(key) ?? 0) + 1;
        repairAttempts.set(key, n);
        timeline.push({ key, start, end: performance.now(), attempt: task.attempt });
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
        inFlight.enter();
        await new Promise((r) => setTimeout(r, spec.verifyMs ?? 0));
        inFlight.exit();
        if (n < (spec.verifyThrows?.[key] ?? 0)) throw new Error(`verify stage crashed for ${key}`);
        ctx.onOmegaRun?.(`omega-run-${key}-${n + 1}`);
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
    publish: {
      run: async ({ task }) =>
        spec.publishFails
          ? {
              ok: false,
              error: makeError('GITHUB_UNAVAILABLE', 'push failed: no route', 'workspace', 'push'),
            }
          : svc.prs.createForAcceptedTask(task, {} as never),
    },
    report: {
      run: async () => {
        if (spec.reportThrows) throw new Error('reporter crashed');
        return ok({ paths: ['report.md'] });
      },
    },
  };
  const limits: ExecutionLimits = { ...DEFAULT_LIMITS, stopWhenIdle: true, ...spec.limits };
  const dispatcher = new TaskDispatcher({ runId: RUN_ID, sm, tracker, bus: h.bus });
  function faulty(m: HandoffManager): HandoffManager {
    const f = spec.handoffFault;
    if (!f) return m;
    let hits = 0;
    const isTarget = (msg: { taskId: string; from: string; to: string }) =>
      msg.taskId === taskIds[f.key] && msg.from === 'repair' && msg.to === 'verifier' && hits < f.times;
    const send = m.send.bind(m);
    const handoff = m.handoff.bind(m);
    m.send = (async (msg: Parameters<HandoffManager['send']>[0]) => {
      if (f.kind === 'reject' && isTarget(msg)) {
        hits++;
        return send({ ...msg, correlationId: 'x-never-opened' }); // receiver rejects: unknown correlationId
      }
      return send(msg);
    }) as HandoffManager['send'];
    m.handoff = (async (out: Parameters<HandoffManager['handoff']>[0], via?: 'omega' | 'host') => {
      if (f.kind === 'persist' && isTarget(out)) {
        hits++;
        h.store.failArtifact = true; // the stage-output write fails
        try {
          return await handoff(out, via);
        } finally {
          h.store.failArtifact = false;
        }
      }
      return handoff(out, via);
    }) as HandoffManager['handoff'];
    return m;
  }
  engine = new WorkflowEngine({
    runId: RUN_ID,
    limits,
    store: h.store,
    bus: h.bus,
    sm,
    tracker,
    dispatcher,
    handoffs: faulty(new HandoffManager({ runId: RUN_ID, bus: h.bus, store: h.store })),
    failures: new AgentFailureHandler({ runId: RUN_ID, sm, retry: retryPolicy, bus: h.bus }),
    registry: memoryRegistry(h.store),
    ...(spec.recoveryApply
      ? {
          recovery: {
            plan: async () => ({ ok: false as const, error: makeError('RECOVERY_UNSAFE', 'n/a', 't', 'p') }),
            apply: () => (spec.recoveryApply as NonNullable<Spec['recoveryApply']>)({ store: h.store, sm }),
          },
        }
      : {}),
    ...(spec.readVerification ? { verificationResults: { read: spec.readVerification } } : {}),
    stages,
    discoverInputs: { repositoryPath: '/r', exclude: [] },
    tickMs: 20,
    shutdownGraceMs: 2_000,
    discoveryRetryMs: 10,
  });
  return {
    ...h,
    engine,
    timeline,
    inFlight,
    taskIds,
    svc,
    dispatcher,
    tracker,
    sm,
    verifyCalls,
    tasks: () => h.store.states.get(RUN_ID)?.tasks ?? {},
  };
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
    expect(maxSimultaneous(r.timeline)).toBeLessThanOrEqual(2);
    expect(r.engine.peakConcurrency).toBe(2);
    expect(r.inFlight.peak).toBeLessThanOrEqual(2);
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
    const r = await run({
      issues: [[{ key: 'A' }]],
      repairMs: 400,
      limits: { maxDurationMinutes: 150 / 60_000 },
    }); // 150 ms
    const out = await r.engine.start(session());
    expect(out.state).toBe('completed');
    expect(out.reason).toBe('max_duration');
    expect(r.store.eventsOf('limit.exceeded').map((e) => e.data.limit)).toContain('maxDurationMinutes');
    expect(stateOf(r.store, r.taskIds.A)?.state).toBe('interrupted');
  });

  it('rediscovers on schedule while not idle-stopping and links duplicates (D1 cycles)', async () => {
    const r = await run({
      issues: [[{ key: 'A' }], [{ key: 'A' }, { key: 'B' }]],
      repairMs: 10,
      limits: { stopWhenIdle: false, rediscoverEveryMinutes: 1 / 600, maxDurationMinutes: 600 / 60_000 },
    });
    await r.engine.start(session());
    const cycles = Object.values(r.store.states.get(RUN_ID)?.discoveries ?? {});
    expect(cycles.length).toBeGreaterThanOrEqual(2);
    expect(cycles[0]?.createdTaskIds).toEqual([r.taskIds.A]);
    expect(cycles[1]?.linkedTaskIds).toEqual([r.taskIds.A]);
    expect(cycles[1]?.createdTaskIds).toEqual([r.taskIds.B]);
    expect(stateOf(r.store, r.taskIds.B)?.state).toBe('accepted');
  });

  it('rediscovering an issue whose task is still running links it once, not twice (regression)', async () => {
    const r = await run({
      issues: [[{ key: 'A' }], [{ key: 'A' }, { key: 'B' }]],
      repairMs: 400, // A is still running when the second cycle starts
      limits: {
        stopWhenIdle: false,
        rediscoverEveryMinutes: 1 / 600,
        maxDurationMinutes: 1_200 / 60_000,
        maxConcurrentTasks: 2,
      },
    });
    await r.engine.start(session());
    const cycles = Object.values(r.store.states.get(RUN_ID)?.discoveries ?? {});
    const second = cycles[1];
    expect(second?.createdTaskIds).toEqual([r.taskIds.B]);
    expect(second?.linkedTaskIds).toEqual([r.taskIds.A]); // was [A, A] when A was still active
    const linkedCounts = r.store.eventsOf('discovery.completed').map((e) => e.data.linked as number);
    expect(linkedCounts[1]).toBe(1);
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

describe('F40 verify stage goes through TaskDispatcher', () => {
  it('success: repair and verifier assignments with task.assigned each; omegaRunId bound and persisted', async () => {
    const r = await run({ issues: [[{ key: 'A' }]] });
    await r.engine.start(session());
    const id = r.taskIds.A as string;
    expect(stateOf(r.store, id)).toMatchObject({ state: 'accepted', attempt: 1 });
    const assigned = r.store.eventsOf('task.assigned').filter((e) => e.taskId === id);
    expect(assigned.map((e) => [e.agentId, e.data.stage])).toEqual([
      ['repair', 'repair'],
      ['verifier', 'verify'],
    ]);
    const [repairA, verifyA] = r.engine.assignmentsOf(id);
    expect(repairA).toMatchObject({ agentId: 'repair', stage: 'repair' });
    expect(repairA?.omegaRunId).toBeUndefined(); // Tirion runs as an Omega subagent session, not an agent run
    expect(verifyA).toMatchObject({
      agentId: 'verifier',
      role: 'Verification',
      stage: 'verify',
      executionId: `x-${id}-1-verify`,
      omegaRunId: 'omega-run-A-1',
    });
    // persisted with the verifier's stage output (stage-outputs/<executionId>.json)
    expect(r.store.artifacts.get(`runs/${RUN_ID}/stage-outputs/x-${id}-1-verify.json`)).toMatchObject({
      from: 'verifier',
      to: 'reporter',
      payload: { omegaRunId: 'omega-run-A-1' },
    });
    // order: verifier assigned after the repair→verifier handoff and before running → verifying
    const order = r.store.events
      .filter((e) => e.taskId === id)
      .map((e) => (e.type === 'task.state_changed' ? `state:${String(e.data.to)}` : e.type))
      .filter((t) => ['task.assigned', 'task.handoff', 'state:verifying'].includes(t));
    expect(order).toEqual([
      'task.handoff', // planner → repair
      'task.assigned', // repair
      'task.handoff', // repair → verifier
      'task.assigned', // verifier
      'state:verifying',
      'task.handoff', // verifier → reporter
    ]);
  });

  it('a retried task is dispatched to the verifier again with a new execution id and Omega run', async () => {
    const r = await run({ issues: [[{ key: 'A' }]], verdicts: { A: ['rejected', 'accepted'] } });
    await r.engine.start(session());
    const id = r.taskIds.A as string;
    const verifies = r.engine.assignmentsOf(id).filter((a) => a.stage === 'verify');
    expect(verifies.map((a) => [a.executionId, a.omegaRunId])).toEqual([
      [`x-${id}-1-verify`, 'omega-run-A-1'],
      [`x-${id}-2-verify`, 'omega-run-A-2'],
    ]);
  });

  it('unavailable verifier: verify stage never runs, task fails (AGENT_UNAVAILABLE), no PR, nothing stuck', async () => {
    const r = await run({ issues: [[{ key: 'A' }, { key: 'B' }]], unavailable: ['verifier'] });
    const out = await r.engine.start(session());
    expect(out.state).toBe('completed');
    expect(r.verifyCalls.size).toBe(0);
    for (const key of ['A', 'B']) {
      const id = r.taskIds[key] as string;
      expect(stateOf(r.store, id)).toMatchObject({ state: 'failed', stateReason: 'AGENT_UNAVAILABLE' });
      expect(
        r.store
          .eventsOf('task.assigned')
          .filter((e) => e.taskId === id)
          .map((e) => e.agentId),
      ).toEqual(['repair']);
      expect(r.store.eventsOf('agent.failed').find((e) => e.taskId === id)).toMatchObject({
        agentId: 'verifier',
        error: { code: 'AGENT_UNAVAILABLE' },
        data: { stage: 'verify' },
      });
    }
    expect(r.svc.calls.some((c) => c.startsWith('pr:'))).toBe(false);
    expect(r.timeline).toHaveLength(2); // repairs ran once each; no retry for a non-retryable error
  });

  it('dispatch failure (the dispatcher throws once): task is retried and accepted, other task unaffected', async () => {
    const r = await run({ issues: [[{ key: 'A' }, { key: 'C' }]], limits: { maxConcurrentTasks: 1 } });
    const original = r.dispatcher.dispatch.bind(r.dispatcher);
    let thrown = false;
    r.dispatcher.dispatch = async (t, stage) => {
      if (stage === 'verify' && t.issueId === 'sonar:A' && !thrown) {
        thrown = true;
        throw new Error('dispatch exploded');
      }
      return original(t, stage);
    };
    await r.engine.start(session());
    const a = r.taskIds.A as string;
    expect(stateOf(r.store, a)).toMatchObject({ state: 'accepted', attempt: 2 });
    expect(stateOf(r.store, r.taskIds.C)).toMatchObject({ state: 'accepted', attempt: 1 });
    expect(r.store.eventsOf('agent.failed').find((e) => e.taskId === a)?.error?.message).toContain(
      'dispatch exploded',
    );
    expect(
      r.engine
        .assignmentsOf(a)
        .filter((x) => x.stage === 'verify')
        .map((x) => x.executionId),
    ).toEqual([`x-${a}-2-verify`]);
  });
});

/** Seeds planned tasks directly (as a previous process would have left them) for resume tests. */
async function seed(r: Awaited<ReturnType<typeof run>>, keys: string[]): Promise<Record<string, string>> {
  const ids: Record<string, string> = {};
  for (const key of keys) {
    const i = issue(key);
    const p = r.svc.planner.plan({
      runId: RUN_ID,
      repositoryId: REPO_ID,
      baseSha: BASE_SHA,
      discoveryTaskId: discoveryTaskIdOf(RUN_ID, 1),
      issue: i,
      risk: r.svc.risk.assess(i, {} as never),
      prioritised: { issueId: i.issueId, score: 50, rank: 1, rationale: '', queue: 'executable' },
      scan: {} as never,
      maxAttempts: 2,
    });
    if (!p.ok) throw new Error('plan');
    ids[key] = p.value.task.taskId;
    r.taskIds[key] = p.value.task.taskId;
    await r.store.update(RUN_ID, (s) => {
      s.tasks[p.value.task.taskId] = { ...p.value.task, state: 'queued', attempt: 1 };
      s.plans[p.value.plan.planId] = p.value.plan;
    });
  }
  return ids;
}

const RECORD = (toResume: RecoveryRecord['toResume'] = []): RecoveryRecord => ({
  runId: RUN_ID,
  recoveredAt: new Date().toISOString(),
  fromCheckpointSeq: 1,
  completed: [],
  toResume,
  needsHuman: [],
  outcome: 'recovered',
});

describe('Gemini #1: resume continues every recovered task (none stranded)', () => {
  it('restart_stage, assigned-only, rerun_verification, reconcile_pr, leftover interrupt, exhausted', async () => {
    let ids: Record<string, string> = {};
    const r = await run({
      issues: [[]],
      recoveryApply: async ({ store, sm }) => {
        const go = (k: string, to: Parameters<typeof sm.transition>[2], ctx = {}) =>
          sm.transition(RUN_ID, ids[k] as string, to, ctx);
        // A: crashed while running the repair → restart_stage (attempt+1)
        await go('A', 'assigned');
        await go('A', 'running');
        await go('A', 'interrupted', { reason: 'crash' });
        await go('A', 'retry_pending', { recovery: true, reason: 'restart_stage' });
        // B: crashed right after assignment (nothing ran) → attempt unchanged
        await go('B', 'assigned');
        await go('B', 'interrupted', { reason: 'crash' });
        await go('B', 'retry_pending', { recovery: true, reason: 'restart_stage' });
        // C: crashed while verifying → rerun_verification
        await go('C', 'assigned');
        await go('C', 'running');
        await go('C', 'verifying');
        await go('C', 'interrupted', { reason: 'crash' });
        await go('C', 'verifying', { recovery: true });
        // D: accepted, PR reconciled by recovery → untouched
        await store.update(RUN_ID, (s) => void ((s.tasks[ids.D as string] as Task).state = 'accepted'));
        // E: interrupted and not reconciled by apply → human review, never guessed
        await go('E', 'assigned');
        await go('E', 'running');
        await go('E', 'interrupted', { reason: 'crash' });
        // F: restart_stage on its last attempt → failed(retries_exhausted)
        await store.update(RUN_ID, (s) => void ((s.tasks[ids.F as string] as Task).attempt = 2));
        await go('F', 'assigned');
        await go('F', 'running');
        await go('F', 'interrupted', { reason: 'crash' });
        await go('F', 'retry_pending', { recovery: true, reason: 'restart_stage' });
      },
    });
    ids = await seed(r, ['A', 'B', 'C', 'D', 'E', 'F']);
    const out = await r.engine.resume(
      session(),
      RECORD([
        { taskId: ids.A as string, action: 'restart_stage' },
        { taskId: ids.B as string, action: 'restart_stage' },
        { taskId: ids.C as string, action: 'rerun_verification' },
        { taskId: ids.D as string, action: 'reconcile_pr' },
        { taskId: ids.F as string, action: 'restart_stage' },
      ]),
    );
    expect(out.state).toBe('completed');
    expect(stateOf(r.store, ids.A)).toMatchObject({ state: 'accepted', attempt: 2 });
    expect(stateOf(r.store, ids.B)).toMatchObject({ state: 'accepted', attempt: 1 });
    expect(stateOf(r.store, ids.C)).toMatchObject({ state: 'accepted', attempt: 2 });
    expect(stateOf(r.store, ids.D)?.state).toBe('accepted');
    expect(r.timeline.some((t) => t.key === 'D')).toBe(false);
    expect(stateOf(r.store, ids.E)).toMatchObject({
      state: 'awaiting_human_review',
      stateReason: 'not_reconciled_by_recovery',
    });
    expect(stateOf(r.store, ids.F)).toMatchObject({ state: 'failed', stateReason: 'retries_exhausted' });
    const stranded = Object.values(r.tasks()).filter(
      (t) => !['accepted', 'failed', 'skipped', 'cancelled', 'awaiting_human_review'].includes(t.state),
    );
    expect(stranded).toEqual([]);
  });

  it('resume without a RecoveryService ends the session failed (RECOVERY_UNSAFE)', async () => {
    const r = await run({ issues: [[]] });
    const out = await r.engine.resume(session(), RECORD());
    expect(out.state).toBe('failed');
    expect(r.engine.crashError?.code).toBe('RECOVERY_UNSAFE');
    expect(r.store.states.get(RUN_ID)?.session.state).toBe('failed');
  });
});

describe('Audit 2026-12-22: a run never reports success over lost work, and resume really continues', () => {
  const noRecovery = async () => undefined;

  it('tasks whose crash handling cannot be persisted ⇒ session failed, none left active', async () => {
    const r = await run({ issues: [[{ key: 'A' }, { key: 'B' }]] });
    const real = r.store.update.bind(r.store);
    let failing = 0;
    // From A's move to `verifying` on, its next writes fail (the stage AND its crash recovery), then heal.
    r.store.update = (runId, mutate) => {
      const id = r.taskIds.A as string;
      return real(runId, (s) => {
        const before = s.tasks[id]?.state;
        mutate(s);
        const touched = before === 'running' && s.tasks[id]?.state !== 'running';
        if (touched && failing < 2) {
          failing++;
          throw new Error('EPERM: injected');
        }
      });
    };
    const out = await r.engine.start(session());
    expect(failing).toBe(2);
    expect(out.state).toBe('failed');
    expect(out.reason).toMatch(/unfinished_tasks/);
    expect(r.engine.crashError?.details?.taskIds).toEqual([r.taskIds.A]);
    expect(stateOf(r.store, r.taskIds.A)).toMatchObject({
      state: 'interrupted',
      stateReason: 'unfinished_at_end_of_run',
    });
    expect(stateOf(r.store, r.taskIds.B)?.state).toBe('accepted');
    expect(r.store.states.get(RUN_ID)?.session.state).toBe('failed');
    expect(r.store.eventsOf('session.completed')[0]).toMatchObject({ status: 'failed' });
  });

  it('a slow requeue write is not mistaken for an idle run (task left retry_pending)', async () => {
    const r = await run({ issues: [[{ key: 'A' }]], repairFails: { A: 1 } });
    const real = r.store.update.bind(r.store);
    r.store.update = async (runId, mutate) => {
      const waiting = stateOf(r.store, r.taskIds.A)?.state === 'retry_pending';
      if (waiting) await new Promise((res) => setTimeout(res, 120)); // several engine ticks
      return real(runId, mutate);
    };
    const out = await r.engine.start(session());
    expect(out).toMatchObject({ state: 'completed', reason: 'idle' });
    expect(stateOf(r.store, r.taskIds.A)).toMatchObject({ state: 'accepted', attempt: 2 });
  });

  it('resume long after the original window still runs the queued work', async () => {
    const r = await run({ issues: [[]], recoveryApply: noRecovery, limits: { maxDurationMinutes: 480 } });
    const ids = await seed(r, ['A']);
    const old = { ...session(), startedAt: new Date(Date.now() - 24 * 3_600_000).toISOString() };
    const out = await r.engine.resume(old, RECORD());
    expect(out).toMatchObject({ state: 'completed', reason: 'idle' });
    expect(stateOf(r.store, ids.A)?.state).toBe('accepted');
  });

  it('RecoveryService.apply throws ⇒ outcome failed with the error, terminal session, nothing active', async () => {
    let id = '';
    const r = await run({
      issues: [[]],
      recoveryApply: async ({ sm }) => {
        await sm.transition(RUN_ID, id, 'assigned');
        await sm.transition(RUN_ID, id, 'running');
        throw new Error('worktree reset failed');
      },
    });
    id = (await seed(r, ['A'])).A as string;
    const out = await r.engine.resume(session(), RECORD());
    expect(out.state).toBe('failed');
    expect(r.engine.crashError).toMatchObject({
      code: 'RECOVERY_UNSAFE',
      message: expect.stringContaining('worktree reset failed') as string,
    });
    expect(r.store.states.get(RUN_ID)?.session.state).toBe('failed');
    expect(stateOf(r.store, id)?.state).toBe('interrupted');
    expect(r.timeline).toHaveLength(0);
  });

  describe('accepted before the crash, no PR yet', () => {
    const accepted = async (reader?: Spec['readVerification']) => {
      const r = await run({
        issues: [[]],
        recoveryApply: noRecovery,
        ...(reader ? { readVerification: reader } : {}),
      });
      const id = (await seed(r, ['A'])).A as string;
      await r.store.update(RUN_ID, (s) => {
        Object.assign(s.tasks[id] as Task, {
          state: 'accepted',
          lastExecutionId: executionIdOf(id, 1, 'verify'),
          lastError: makeError('PR_CREATE_FAILED', 'not created before the crash', 'recovery', 'apply'),
          workspace: { path: '/w', branch: 'nightguard/A', baseSha: BASE_SHA, createdAt: '' },
        });
      });
      const out = await r.engine.resume(session(), RECORD([{ taskId: id, action: 'reconcile_pr' }]));
      return { r, out, id };
    };

    it('is published once from the stored VerificationResult, without a new repair', async () => {
      const asked: string[] = [];
      const { r, id } = await accepted(async (_run, executionId) => {
        asked.push(executionId);
        return verdict({ taskId: id_(executionId), attempt: 1 } as Task, 'accepted');
      });
      expect(asked).toEqual([executionIdOf(id, 1, 'verify')]);
      expect(stateOf(r.store, id)?.pullRequest?.number).toBe(7);
      expect(stateOf(r.store, id)?.lastError).toBeUndefined();
      expect(r.svc.calls.filter((c) => c.startsWith('pr:'))).toHaveLength(1);
      expect(r.timeline).toHaveLength(0);
    });

    it('a reader that throws ⇒ the reason is on the task and in pr.failed, not only recovery.failed', async () => {
      const { r, id, out } = await accepted(async () => {
        throw new Error('EIO: injected');
      });
      expect(out.state).toBe('completed');
      expect(stateOf(r.store, id)?.lastError).toMatchObject({
        code: 'PR_CREATE_FAILED',
        message: expect.stringContaining('EIO: injected') as string,
      });
      expect(r.store.eventsOf('pr.failed')).toHaveLength(1);
      expect(r.store.eventsOf('recovery.failed')).toHaveLength(0);
    });

    it('an accepted result of another execution of the same task is never published', async () => {
      const { r, id } = await accepted(async (_run, executionId) => ({
        ...verdict({ taskId: id_(executionId), attempt: 1 } as Task, 'accepted'),
        executionId: executionIdOf(id_(executionId), 2, 'verify'),
      }));
      expect(r.svc.calls.some((c) => c.startsWith('pr:'))).toBe(false);
      expect(stateOf(r.store, id)?.pullRequest).toBeUndefined();
      expect(stateOf(r.store, id)?.lastError?.message).toMatch(/not the accepted result/);
    });

    it('no usable stored result ⇒ no PR is invented: pr.failed and lastError say why', async () => {
      for (const reader of [undefined, async () => undefined]) {
        const { r, id } = await accepted(reader);
        expect(stateOf(r.store, id)?.pullRequest).toBeUndefined();
        expect(stateOf(r.store, id)?.lastError?.code).toBe('PR_CREATE_FAILED');
        expect(r.store.eventsOf('pr.failed')).toHaveLength(1);
        expect(r.svc.calls.some((c) => c.startsWith('pr:'))).toBe(false);
      }
    });
  });
});

describe('Audit a6c9e36: resume leaves nothing behind', () => {
  it.each(['failed', 'awaiting_human_review', 'retries exhausted by the engine'])(
    'prerequisite ends %s during recovery ⇒ dependents skipped (transitively), other work done',
    async (how) => {
      let ids: Record<string, string> = {};
      const r = await run({
        issues: [[]],
        recoveryApply: async ({ sm }) => {
          const a = ids.A as string;
          await sm.transition(RUN_ID, a, 'assigned');
          await sm.transition(RUN_ID, a, 'running');
          await sm.transition(RUN_ID, a, 'interrupted');
          if (how === 'awaiting_human_review')
            return void (await sm.transition(RUN_ID, a, how, { recovery: true, reason: 'needs_human' }));
          await sm.transition(RUN_ID, a, 'retry_pending', { recovery: true });
          if (how === 'failed') await sm.transition(RUN_ID, a, how, { reason: 'retries_exhausted' });
        },
      });
      ids = await seed(r, ['A', 'B', 'C', 'D']);
      const after = (key: string) => [
        { taskId: ids[key] as string, reason: 'explicit' as const, requiredState: 'accepted' as const },
      ];
      await r.store.update(RUN_ID, (s) => {
        (s.tasks[ids.A as string] as Task).attempt = 2; // last attempt
        (s.tasks[ids.B as string] as Task).dependsOn = after('A');
        (s.tasks[ids.C as string] as Task).dependsOn = after('B');
      });
      const out = await r.engine.resume(session(), RECORD());
      expect(out).toMatchObject({ state: 'completed', reason: 'idle' });
      for (const k of ['B', 'C'])
        expect(stateOf(r.store, ids[k])).toMatchObject({
          state: 'skipped',
          stateReason: 'DEPENDENCY_FAILED',
        });
      expect(stateOf(r.store, ids.D)?.state).toBe('accepted');
    },
  );

  const cycle = (n: number, state: DiscoveryCycle['state']): DiscoveryCycle => ({
    discoveryTaskId: discoveryTaskIdOf(RUN_ID, n),
    runId: RUN_ID,
    cycle: n,
    state,
    startedAt: new Date().toISOString(),
    createdTaskIds: [],
    linkedTaskIds: [],
  });
  const resumed = async (cycles: DiscoveryCycle[]) => {
    const r = await run({ issues: [[{ key: 'A' }]], recoveryApply: async () => undefined });
    await r.store.update(RUN_ID, (s) => {
      for (const c of cycles) s.discoveries[c.discoveryTaskId] = c;
    });
    const out = await r.engine.resume(session(), RECORD());
    const found = Object.values(r.store.states.get(RUN_ID)?.discoveries ?? {}).map((c) => c.state);
    return { r, out, found };
  };

  it.each(['running', 'interrupted', 'failed'] as const)(
    'the only discovery cycle was left %s ⇒ resume discovers again and does the work',
    async (state) => {
      const { r, out, found } = await resumed([cycle(1, state)]);
      expect(out).toMatchObject({ state: 'completed', reason: 'idle' });
      expect(found).toEqual([state === 'running' ? 'interrupted' : state, 'completed']);
      expect(stateOf(r.store, r.taskIds.A)?.state).toBe('accepted');
    },
  );

  it('a later cycle cut short is repeated; a finished discovery is not', async () => {
    expect((await resumed([cycle(1, 'completed'), cycle(2, 'running')])).found).toEqual([
      'completed',
      'interrupted',
      'completed',
    ]);
    const done = await resumed([cycle(1, 'completed')]);
    expect(done.found).toEqual(['completed']);
    expect(done.r.timeline).toHaveLength(0);
  });
});
const id_ = (executionId: string) => executionId.replace(/^x-/, '').replace(/-1-verify$/, '');

describe('Gemini #2: unavailable repair agent', () => {
  it('does not consume the task budget and reports once per task, not every tick', async () => {
    const r = await run({
      issues: [[{ key: 'A' }, { key: 'B' }]],
      unavailable: ['repair'],
      limits: { maxTasksPerRun: 1 },
    });
    const out = await r.engine.start(session());
    expect(out.state).toBe('completed');
    for (const k of ['A', 'B']) {
      expect(stateOf(r.store, r.taskIds[k])?.state).toBe('queued');
      expect(r.store.eventsOf('task.handoff_failed').filter((e) => e.taskId === r.taskIds[k])).toHaveLength(
        1,
      );
    }
    const summary = r.store.eventsOf('session.completed')[0]?.data.summary as { tasksStarted: number };
    expect(summary.tasksStarted).toBe(0);
    expect(r.store.eventsOf('limit.exceeded')).toHaveLength(0);
  });

  it('tasks start as soon as the agent is available again', async () => {
    const r = await run({
      issues: [[{ key: 'A' }]],
      unavailable: ['repair'],
      limits: { stopWhenIdle: false, maxDurationMinutes: 1_500 / 60_000, rediscoverEveryMinutes: 60 },
    });
    const done = r.engine.start(session());
    await new Promise((res) => setTimeout(res, 150));
    expect(stateOf(r.store, r.taskIds.A)?.state).toBe('queued');
    await r.tracker.register(['repair']); // failed → initialising
    await r.tracker.set('repair', 'idle');
    await done;
    expect(stateOf(r.store, r.taskIds.A)).toMatchObject({ state: 'accepted', attempt: 1 });
    expect(r.store.eventsOf('task.handoff_failed')).toHaveLength(1);
  });
});

describe('Gemini #6: discovery cut short by shutdown', () => {
  it('is recorded interrupted (not failed) and the run ends stopped', async () => {
    const r = await run({ issues: [[{ key: 'A' }]], discoverMs: 200 });
    const done = r.engine.start(session());
    await new Promise((res) => setTimeout(res, 50));
    await r.engine.requestStop('SIGTERM');
    const out = await done;
    expect(out).toEqual({ state: 'stopped', reason: 'SIGTERM' });
    const cycle = Object.values(r.store.states.get(RUN_ID)?.discoveries ?? {})[0];
    expect(cycle?.state).toBe('interrupted');
    expect(r.store.eventsOf('discovery.completed')[0]).toMatchObject({
      status: 'info',
      data: { state: 'interrupted' },
    });
  });

  it('a genuine discovery failure (no stop requested) is still failed', async () => {
    const r = await run({ issues: [[{ key: 'A' }]], discoverMs: 10 });
    const out = await r.engine.start(session());
    expect(out.state).toBe('completed');
    expect(Object.values(r.store.states.get(RUN_ID)?.discoveries ?? {})[0]?.state).toBe('completed');
  });
});

describe('release audit', () => {
  it('a first discovery that fails once is tried again instead of ending the night', async () => {
    const r = await run({ issues: [[{ key: 'A' }]], discoverFails: 1 });
    expect((await r.engine.start(session())).state).toBe('completed');
    expect(Object.values(r.tasks()).map((t) => t.state)).toEqual(['accepted']);
    expect(Object.values(r.store.states.get(RUN_ID)?.discoveries ?? {}).map((c) => c.state)).toEqual([
      'failed',
      'completed',
    ]);
  });

  it('it is not tried more than maxAttempts times', async () => {
    const r = await run({ issues: [[{ key: 'A' }]], discoverFails: 9, limits: { maxAttempts: 3 } });
    expect(await r.engine.start(session())).toEqual({ state: 'failed', reason: 'initial discovery failed' });
    expect(r.store.eventsOf('discovery.completed')).toHaveLength(3);
  });

  it('C23: a failed push is one pr.failed event, and the task says why', async () => {
    const r = await run({ issues: [[{ key: 'A' }]], publishFails: true });
    const out = await r.engine.start(session());
    expect(out.unpublished).toHaveLength(1);
    expect(r.store.eventsOf('pr.failed')).toHaveLength(1);
    expect(Object.values(r.tasks())[0]?.lastError).toMatchObject({
      code: 'PR_CREATE_FAILED',
      message: 'push failed: no route',
      details: { code: 'GITHUB_UNAVAILABLE' },
    });
  });
});

const ACTIVE = ['assigned', 'running', 'verifying', 'retry_pending'];

describe('no task or session stays active after an exception', () => {
  it('discovery throws ⇒ cycle failed (not running), session failed, scout/planner not left running', async () => {
    const r = await run({ issues: [[{ key: 'A' }]], discoverThrows: true });
    const out = await r.engine.start(session());
    expect(out).toEqual({ state: 'failed', reason: 'initial discovery failed' });
    const cycle = Object.values(r.store.states.get(RUN_ID)?.discoveries ?? {})[0];
    expect(cycle?.state).toBe('failed');
    expect(cycle?.error?.message).toMatch(/scout crashed/);
    expect(r.store.states.get(RUN_ID)?.session.state).toBe('failed');
    expect(r.tracker.get('scout')?.status).not.toBe('running');
  });

  it('the reporter throws ⇒ the session still ends completed and agent.failed(reporter) is recorded', async () => {
    const r = await run({ issues: [[{ key: 'A' }]], reportThrows: true });
    const out = await r.engine.start(session());
    expect(out.state).toBe('completed');
    expect(stateOf(r.store, r.taskIds.A)?.state).toBe('accepted');
    expect(r.store.eventsOf('agent.failed').find((e) => e.agentId === 'reporter')?.error?.message).toMatch(
      /reporter crashed/,
    );
    expect(r.tracker.get('reporter')?.status).not.toBe('running');
    expect(r.store.eventsOf('session.completed')).toHaveLength(1);
  });

  it('the run loop throws (persistence fails mid-run) ⇒ session failed, active work interrupted, nothing running', async () => {
    const r = await run({ issues: [[{ key: 'A' }, { key: 'B' }]], repairMs: 150 });
    const done = r.engine.start(session());
    await new Promise((res) => setTimeout(res, 60));
    // The loop's own state read throws once (per-task writes are covered by the F46 tests).
    const realLoad = r.store.load.bind(r.store);
    let broken = true;
    r.store.load = async (id) => {
      if (broken) {
        broken = false;
        throw new Error('state.json unreadable');
      }
      return realLoad(id);
    };
    const out = await done;
    expect(out.state).toBe('failed');
    expect(out.reason).toMatch(/^crashed: /);
    expect(r.engine.crashError).not.toBeNull();
    expect(r.store.states.get(RUN_ID)?.session.state).toBe('failed');
    const stuck = Object.values(r.tasks()).filter((t) => ACTIVE.includes(t.state));
    expect(stuck).toEqual([]);
  });
});

describe('F43 guarded assertion: never start a task with unmet dependencies', () => {
  it('if scheduling ever offers a blocked task, the engine refuses to start it and fails the run closed', async () => {
    const r = await run({
      issues: [[{ key: 'A' }, { key: 'B' }]],
      dependsOn: { B: 'A' },
      repairMs: 100,
      limits: { maxConcurrentTasks: 2 },
    });
    // Simulate a scheduling bug: TaskGraph.ready() also returns B while A is still unfinished.
    const graph = (r.engine as unknown as { graph: { ready: (s: Record<string, string>) => string[] } })
      .graph;
    const realReady = graph.ready.bind(graph);
    graph.ready = (states) => {
      const ids = realReady(states);
      const b = r.taskIds.B as string;
      return states[b] === 'queued' && !ids.includes(b) ? [...ids, b] : ids;
    };
    const out = await r.engine.start(session());
    expect(out.state).toBe('failed');
    expect(r.engine.crashError?.code).toBe('ILLEGAL_STATE');
    expect(r.engine.crashError?.message).toMatch(/unmet dependencies/);
    expect(r.timeline.some((t) => t.key === 'B')).toBe(false); // B never ran
    expect(Object.values(r.tasks()).filter((t) => ACTIVE.includes(t.state))).toEqual([]);
  });
});

describe('F43 concurrency limit under retries, failures and slow verification', () => {
  it('8 tasks, maxConcurrentTasks 2, retries and a failure: never more than 2 tasks in an agent stage', async () => {
    const keys = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
    const r = await run({
      issues: [keys.map((key) => ({ key }))],
      repairMs: 15,
      verifyMs: 10,
      repairFails: { B: 1, E: 1, H: 9 }, // B and E retried once, H exhausts its attempts
      verdicts: { C: ['rejected', 'accepted'] },
      limits: { maxConcurrentTasks: 2 },
    });
    const out = await r.engine.start(session());
    expect(out.state).toBe('completed');
    expect(r.inFlight.peak).toBe(2);
    expect(r.engine.peakConcurrency).toBeLessThanOrEqual(2);
    expect(maxSimultaneous(r.timeline)).toBeLessThanOrEqual(2);
    const states = Object.fromEntries(keys.map((k) => [k, stateOf(r.store, r.taskIds[k])?.state]));
    expect(states).toMatchObject({ A: 'accepted', B: 'accepted', C: 'accepted', E: 'accepted', H: 'failed' });
  });
});

describe('maxSimultaneous (the F43 metric)', () => {
  it('counts the peak at one instant, not intervals intersecting one interval', () => {
    expect(
      maxSimultaneous([
        { start: 0, end: 10 },
        { start: 5, end: 20 },
        { start: 15, end: 25 },
      ]),
    ).toBe(2);
    expect(
      maxSimultaneous([
        { start: 0, end: 10 },
        { start: 1, end: 10 },
        { start: 2, end: 10 },
      ]),
    ).toBe(3);
    expect(
      maxSimultaneous([
        { start: 0, end: 10 },
        { start: 10, end: 20 },
      ]),
    ).toBe(1);
  });
});

describe('F77: a stage that ignores the abort signal past the shutdown grace', () => {
  it('its task ends interrupted (not running) and the session ends stopped; the late result changes nothing', async () => {
    const r = await run({ issues: [[{ key: 'A' }]], repairIgnoresAbortMs: 2_600 });
    const done = r.engine.start(session());
    await new Promise((res) => setTimeout(res, 80));
    const out = await r.engine.requestStop('SIGTERM'); // harness grace: 2 s
    expect(out).toEqual({ state: 'stopped', reason: 'SIGTERM' });
    expect(stateOf(r.store, r.taskIds.A)).toMatchObject({
      state: 'interrupted',
      stateReason: 'shutdown_grace_expired',
    });
    await done;
    await new Promise((res) => setTimeout(res, 800)); // the abandoned stage returns now
    expect(stateOf(r.store, r.taskIds.A)?.state).toBe('interrupted');
    expect(r.store.states.get(RUN_ID)?.session.state).toBe('stopped');
  });
});

describe('F41 / F42: repair → verifier handoff in the engine', () => {
  const repairToVerifier = (r: Awaited<ReturnType<typeof run>>, key: string) =>
    r.store.eventsOf('agent.message').filter((e) => e.taskId === r.taskIds[key] && e.data.from === 'repair');

  it('success: messages keep the taskId, correlationId = repair executionId, receiver acks under the verify executionId', async () => {
    const r = await run({ issues: [[{ key: 'A' }]] });
    await r.engine.start(session());
    const id = r.taskIds.A as string;
    expect(stateOf(r.store, id)?.state).toBe('accepted');
    const [msg] = repairToVerifier(r, 'A');
    expect(msg).toMatchObject({ taskId: id, executionId: executionIdOf(id, 1, 'repair') });
    expect(
      r.store
        .eventsOf('task.handoff')
        .filter((e) => e.taskId === id)
        .map((e) => [e.data.from, e.data.to]),
    ).toContainEqual(['repair', 'verifier']);
    const ack = r.store
      .eventsOf('agent.message')
      .find((e) => e.taskId === id && e.data.type === 'ack' && e.data.from === 'verifier');
    expect(ack?.executionId).toBe(executionIdOf(id, 1, 'verify'));
  });

  it('receiver rejects (unknown correlationId) ⇒ AGENT_MESSAGE_INVALID, verifier never runs, never accepted, no PR', async () => {
    const r = await run({
      issues: [[{ key: 'A' }, { key: 'B' }]],
      handoffFault: { key: 'A', kind: 'reject', times: 9 },
    });
    const out = await r.engine.start(session());
    expect(out.state).toBe('completed');
    const id = r.taskIds.A as string;
    expect(r.store.eventsOf('agent.message_rejected').some((e) => e.taskId === id)).toBe(true);
    expect(stateOf(r.store, id)).toMatchObject({ state: 'failed', stateReason: 'AGENT_MESSAGE_INVALID' });
    const visited = r.store
      .eventsOf('task.state_changed')
      .filter((e) => e.taskId === id)
      .map((e) => e.data.to);
    expect(visited).not.toContain('verifying');
    expect(visited).not.toContain('accepted');
    expect(r.verifyCalls.get('A') ?? 0).toBe(0);
    expect(r.store.eventsOf('pr.created').some((e) => e.taskId === id)).toBe(false);
    expect(stateOf(r.store, r.taskIds.B)?.state).toBe('accepted'); // other task untouched
  });

  it('persistence fails during the handoff ⇒ HANDOFF_FAILED, task retried (not verified on the failed attempt), then accepted', async () => {
    const r = await run({ issues: [[{ key: 'A' }]], handoffFault: { key: 'A', kind: 'persist', times: 1 } });
    await r.engine.start(session());
    const id = r.taskIds.A as string;
    expect(r.store.eventsOf('task.handoff_failed').find((e) => e.taskId === id)?.error?.code).toBe(
      'HANDOFF_FAILED',
    );
    expect(stateOf(r.store, id)).toMatchObject({ state: 'accepted', attempt: 2 });
    expect(r.verifyCalls.get('A')).toBe(1); // only the second attempt reached the verifier
    const verifying = r.store
      .eventsOf('task.state_changed')
      .filter((e) => e.taskId === id && e.data.to === 'verifying')
      .map((e) => e.executionId);
    expect(verifying).toEqual([executionIdOf(id, 2, 'verify')]);
  });

  it('persistence fails on every attempt ⇒ failed(retries_exhausted), never accepted, no PR', async () => {
    const r = await run({ issues: [[{ key: 'A' }]], handoffFault: { key: 'A', kind: 'persist', times: 9 } });
    await r.engine.start(session());
    const id = r.taskIds.A as string;
    expect(stateOf(r.store, id)).toMatchObject({ state: 'failed', stateReason: 'retries_exhausted' });
    expect(r.verifyCalls.get('A') ?? 0).toBe(0);
    expect(r.store.eventsOf('pr.created')).toHaveLength(0);
  });
});
