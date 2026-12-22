/**
 * Composition root for one run: wires the real Omega runtime, the orchestration services and the other
 * owners' services (passed in; never constructed here). Agneay's CLI calls `prepareRun` after
 * SessionManager.create; a failure leaves the session to be marked `failed_to_start`.
 */
import type { NightGuardError, Result, RunId } from '../contracts/common.js';
import type { EventBus } from '../contracts/events.js';
import type { ExecutionLimits } from '../contracts/orchestration.js';
import type { StateStore } from '../contracts/persistence.js';
import { buildToolset } from '../agents/tools.js';
import type { ToolServices } from '../agents/tools.js';
import { ok } from '../core/errors.js';
import { TaskStateMachine } from '../core/tasks/TaskStateMachine.js';
import type { AgentActivity } from '../core/workflows/techDebtWorkflow.js';
import {
  DiscoverStage,
  PublishStage,
  RepairStage,
  ReportStage,
  VerifyStage,
} from '../core/workflows/techDebtWorkflow.js';
import type { OmegaRuntimeHandle } from '../runtime/omega.js';
import { AgentFailureHandler } from './AgentFailureHandler.js';
import { AgentStatusTracker } from './AgentStatusTracker.js';
import { HandoffManager } from './HandoffManager.js';
import { OmegaRuntimeFactory } from './OmegaRuntimeFactory.js';
import type { OrchestrationConfig } from './OmegaRuntimeFactory.js';
import type {
  PrService,
  RecoveryService,
  RepairService,
  RetryPolicy,
  TaskRegistry,
  TirionAdapter,
  VerificationResultReader,
  WorkspaceManager,
} from './ports.js';
import { TaskDispatcher } from './TaskDispatcher.js';
import { WorkflowEngine } from './WorkflowEngine.js';
import type { WorkflowEngineDeps } from './WorkflowEngine.js';

export interface RunServices extends ToolServices {
  store: StateStore;
  retry: RetryPolicy;
  registry: TaskRegistry;
  recovery?: RecoveryService;
  /** Needed on resume to publish a task that was accepted before a crash (C21). */
  verificationResults?: VerificationResultReader;
  workspaces: WorkspaceManager;
  prs: PrService;
  repair: RepairService;
  tirion: TirionAdapter;
}

export interface PrepareRunInput {
  runId: RunId;
  bus: EventBus;
  services: RunServices;
  omega: OrchestrationConfig;
  limits: ExecutionLimits;
  /** Provider key NAMES the Tirion sandbox may receive (never GITHUB_TOKEN / SONAR_TOKEN). */
  tirionSecretEnv: string[];
  /** Supervisor grace on top of tirion --timeout (default 60 s, doc 01 §4.6). */
  tirionGraceMs?: number;
  discoverInputs: WorkflowEngineDeps['discoverInputs'];
  /** false: accepted repairs stay on local branches (`github.createPullRequests`). Default true. */
  createPullRequests?: boolean;
  heartbeatStaleMs?: number;
}

export interface PreparedRun {
  engine: WorkflowEngine;
  tracker: AgentStatusTracker;
  runtime: OmegaRuntimeHandle;
  subagentSessions: Set<string>;
}

const FORBIDDEN_SANDBOX_ENV = new Set(['GITHUB_TOKEN', 'SONAR_TOKEN', 'OMEGA_STORE_KEY']);

export async function prepareRun(input: PrepareRunInput): Promise<Result<PreparedRun>> {
  const { runId, bus, services, limits } = input;
  const tracker = new AgentStatusTracker({
    runId,
    store: services.store,
    bus,
    staleAfterMs: input.heartbeatStaleMs ?? 60_000,
  });
  const factory = new OmegaRuntimeFactory({ bus, tracker });
  const init = await factory.create(runId, input.omega, buildToolset(services));
  if (!init.ok) return init as Result<never> & { ok: false; error: NightGuardError };
  const runtime = init.value.handle;

  let engine: WorkflowEngine | null = null;
  const sm = new TaskStateMachine({
    store: services.store,
    bus,
    onCheckpointFailure: (e) => engine?.onCheckpointFailure(e),
  });
  // Omega lifecycle hooks → F44 agent status (observe-only, D18; a failed write never breaks the run).
  const activity: AgentActivity = {
    started: (id, w) => tracker.begin(id, w).catch(() => undefined),
    ended: (id, w) => tracker.end(id, w).catch(() => undefined),
  };
  const subagentSessions = new Set<string>();
  const secretEnv = input.tirionSecretEnv.filter((k) => !FORBIDDEN_SANDBOX_ENV.has(k));
  engine = new WorkflowEngine({
    runId,
    limits,
    store: services.store,
    bus,
    sm,
    tracker,
    dispatcher: new TaskDispatcher({ runId, sm, tracker, bus }),
    handoffs: new HandoffManager({ runId, bus, store: services.store }),
    failures: new AgentFailureHandler({ runId, sm, retry: services.retry, bus }),
    registry: services.registry,
    ...(services.recovery ? { recovery: services.recovery } : {}),
    ...(services.verificationResults ? { verificationResults: services.verificationResults } : {}),
    stages: {
      discover: new DiscoverStage(runtime, {
        maxRunDurationMs: limits.omegaMaxRunDurationMs,
        maxHandoffs: limits.maxHandoffs,
        activity,
      }),
      repair: new RepairStage(
        runtime,
        { workspaces: services.workspaces, repair: services.repair, tirion: services.tirion },
        {
          tirionTimeoutSec: limits.tirionTimeoutSec,
          secretEnv,
          ...(input.tirionGraceMs !== undefined ? { graceMs: input.tirionGraceMs } : {}),
          onSession: (id) => subagentSessions.add(id),
        },
      ),
      verify: new VerifyStage(runtime, {
        // the verifier's own model calls on top of the pipeline it runs
        maxRunDurationMs: limits.verificationTimeoutSec * 1000 + limits.omegaMaxRunDurationMs,
        limit: 'verificationTimeoutSec',
        activity,
      }),
      publish: new PublishStage(
        { workspaces: services.workspaces, prs: services.prs },
        { createPullRequests: input.createPullRequests ?? true },
      ),
      report: new ReportStage(runtime, { maxRunDurationMs: limits.omegaMaxRunDurationMs, activity }),
    },
    discoverInputs: input.discoverInputs,
    createPullRequests: input.createPullRequests ?? true,
  });
  return ok({ engine, tracker, runtime, subagentSessions });
}
