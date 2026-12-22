/**
 * Tech-debt workflow stage executors (doc 01 §3, §4.9). Each runs real Omega (agents through
 * OmegaRuntimeHandle.runAgent, Tirion through the Omega SubagentSupervisor) and takes its result from the
 * tool records of its execution scope (src/agents/scope.ts), never from model prose.
 */
import type { AgentId, NightGuardError, Result } from '../../contracts/common.js';
import type { RepairPlan } from '../../contracts/maintenance.js';
import type { RepairExecution } from '../../contracts/repair.js';
import type { Task } from '../../contracts/tasks.js';
import type { PullRequestRef, VerificationResult } from '../../contracts/verification.js';
import type { Workspace } from '../../contracts/workspace.js';
import type { DiscoverInputs, PlannerOutput, ScoutOutput, VerifyInputs } from '../../agents/tools.js';
import { lastOutput, toolsStopped, withScope } from '../../agents/scope.js';
import type { ToolRecord } from '../../agents/scope.js';
import type { PrService, RepairService, TirionAdapter, WorkspaceManager } from '../../orchestration/ports.js';
import type { LifecycleHooks, OmegaRuntimeHandle } from '../../runtime/omega.js';
import { fail, makeError, ok, toNightGuardError } from '../errors.js';
import type { StageContext, StageExecutor } from './stages.js';
import { boundedSignal } from './stages.js';

const C = 'core/workflows/techDebtWorkflow';

export interface AgentActivity {
  /** Called from Omega lifecycle hooks (observe-only, D18). */
  started(agentId: AgentId, workItemId: string): void | Promise<void>;
  ended(agentId: AgentId, workItemId: string): void | Promise<void>;
}

const hooksFor = (activity: AgentActivity | undefined, workItemId: string): LifecycleHooks => ({
  onAgentStart: (id) => activity?.started(id as AgentId, workItemId),
  onAgentEnd: (id) => activity?.ended(id as AgentId, workItemId),
});

function missing(tool: string, agentId: AgentId, records: ToolRecord[], ctx: StageContext): NightGuardError {
  const failed = [...records].reverse().find((r) => r.tool === tool && !r.ok);
  const why = failed
    ? `tool ${tool} failed: ${JSON.stringify(failed.output)}`
    : `agent ${agentId} did not call ${tool}`;
  return makeError('AGENT_RUN_FAILED', why, C, `${agentId}.run`, {
    runId: ctx.runId,
    details: { agentId, tool, executionId: ctx.executionId },
  });
}

/**
 * F40 / F78: an agent stage as an Omega durable run. `DurableRunController.submit` gives the run id before
 * the agent runs (reported through ctx.onOmegaRun), `dispatch` runs it in this process inside the
 * execution scope, with the shutdown signal and a deadline (`maxRunDurationMs`, named `limit` in events).
 * Anything but `succeeded` is a stage failure. A deadline hit also emits `limit.exceeded`. A run parked
 * for human input is not retryable: nobody answers overnight (F72).
 */
async function runDurableAgent(
  runtime: OmegaRuntimeHandle,
  agentId: 'verifier' | 'reporter',
  prompt: string,
  ctx: StageContext,
  inputs: Record<string, unknown>,
  opts: { maxRunDurationMs: number; limit?: string; activity?: AgentActivity | undefined },
): Promise<{ ok: true; records: ToolRecord[] } | { ok: false; error: NightGuardError }> {
  const started = Date.now();
  const signal = boundedSignal(ctx.signal, opts.maxRunDurationMs);
  const { value: run, records } = await withScope(
    { runId: ctx.runId, workItemId: ctx.workItemId, executionId: ctx.executionId, inputs, signal },
    async () => {
      const id = await runtime.submitDurable(agentId, prompt, {
        metadata: { runId: ctx.runId, workItemId: ctx.workItemId, executionId: ctx.executionId, agentId },
        signal: ctx.signal,
        maxDurationMs: opts.maxRunDurationMs,
      });
      ctx.onOmegaRun?.(id);
      await opts.activity?.started(agentId, ctx.workItemId);
      try {
        return await runtime.dispatchDurable(id);
      } finally {
        await toolsStopped();
        await opts.activity?.ended(agentId, ctx.workItemId);
      }
    },
  );
  if (run.status === 'succeeded') return { ok: true, records };
  const elapsed = Date.now() - started;
  const timedOut =
    !ctx.signal.aborted && run.status !== 'waiting_for_input' && elapsed >= opts.maxRunDurationMs;
  if (timedOut) {
    await ctx.emit({
      runId: ctx.runId,
      type: 'limit.exceeded',
      ...(ctx.workItemId.startsWith('t-') ? { taskId: ctx.workItemId } : {}),
      agentId,
      executionId: ctx.executionId,
      status: 'failed',
      data: {
        limit: opts.limit ?? 'omegaMaxRunDurationMs',
        value: opts.maxRunDurationMs,
        elapsedMs: elapsed,
      },
    });
  }
  const parked = run.status === 'waiting_for_input' || run.status === 'paused';
  return {
    ok: false,
    error: makeError(
      'AGENT_RUN_FAILED',
      parked
        ? `${agentId} durable run ${run.durableRunId} asked for input (${run.status}) in unattended mode`
        : `${agentId} durable run ${run.durableRunId} ${run.status}${run.error ? `: ${run.error}` : ''}`,
      C,
      `${agentId}.durable`,
      {
        runId: ctx.runId,
        ...(parked ? { retryable: false } : {}),
        details: { agentId, durableRunId: run.durableRunId, status: run.status, timedOut },
      },
    ),
  };
}

// ---------------------------------------------------------------- discover (scout → planner)
export interface DiscoverOutput {
  scout: ScoutOutput;
  planner: PlannerOutput;
  handoffChain: string[];
  /** 'omega' when the scout handed off natively; 'host' when the engine had to start the planner itself. */
  plannerHandoff: 'omega' | 'host';
  omegaRunIds: string[];
}

export class DiscoverStage implements StageExecutor<DiscoverInputs, DiscoverOutput> {
  readonly stage = 'discover' as const;
  readonly agentId = 'scout' as const;
  constructor(
    private readonly runtime: OmegaRuntimeHandle,
    private readonly opts: { maxRunDurationMs: number; maxHandoffs: number; activity?: AgentActivity },
  ) {}

  async run(input: DiscoverInputs, ctx: StageContext): Promise<Result<DiscoverOutput>> {
    try {
      const { value, records } = await withScope(
        { runId: ctx.runId, workItemId: ctx.workItemId, executionId: ctx.executionId, inputs: { ...input } },
        async () => {
          const signal = boundedSignal(ctx.signal, this.opts.maxRunDurationMs);
          const first = await this.runtime.runAgent(
            'scout',
            `Discovery ${ctx.workItemId}: establish the repository context, then hand off to planner.`,
            {
              maxHandoffs: this.opts.maxHandoffs,
              signal,
              hooks: hooksFor(this.opts.activity, ctx.workItemId),
            },
          );
          const via: 'omega' | 'host' = first.handoffChain.includes('planner') ? 'omega' : 'host';
          return { runs: [first], via, chain: first.handoffChain };
        },
      );
      const scan = lastOutput<{ context: ScoutOutput['context']; scan: ScoutOutput['scan'] }>(
        records,
        'scan_repository',
      );
      const branches = lastOutput<ScoutOutput['branches']>(records, 'detect_branches');
      if (!scan) return fail(missing('scan_repository', 'scout', records, ctx));
      if (!branches) return fail(missing('detect_branches', 'scout', records, ctx));
      const scout: ScoutOutput = { context: scan.context, branches, scan: scan.scan };

      let planner = lastOutput<PlannerOutput>(records, 'build_repair_plans');
      const chain = [...value.chain];
      const omegaRunIds = value.runs.map((r) => r.omegaRunId);
      let via = value.via;
      if (!planner) {
        // The scout model did not hand off (or the planner stopped early): the engine starts the planner
        // itself in the same scope, so the planner's tools still see the scout's records. Recorded as a
        // host-side handoff by the caller (HandoffManager), never hidden.
        via = 'host';
        const second = await withScope(
          {
            runId: ctx.runId,
            workItemId: ctx.workItemId,
            executionId: ctx.executionId,
            inputs: { ...input },
          },
          () =>
            this.runtime.runAgent(
              'planner',
              `Discovery ${ctx.workItemId}: scout output is available. Fetch, assess and plan.`,
              {
                maxHandoffs: 0,
                signal: boundedSignal(ctx.signal, this.opts.maxRunDurationMs),
                hooks: hooksFor(this.opts.activity, ctx.workItemId),
              },
            ),
          records,
        );
        omegaRunIds.push(second.value.omegaRunId);
        chain.push(...second.value.handoffChain);
        planner = lastOutput<PlannerOutput>(second.records, 'build_repair_plans');
        if (!planner) return fail(missing('build_repair_plans', 'planner', second.records, ctx));
      }
      return ok({ scout, planner, handoffChain: chain, plannerHandoff: via, omegaRunIds });
    } catch (err) {
      return fail(toNightGuardError(err, 'AGENT_RUN_FAILED', C, 'discover', { runId: ctx.runId }));
    }
  }
}

// ---------------------------------------------------------------- repair (Omega subagent → Tirion)
export interface RepairInput {
  task: Task;
  plan: RepairPlan;
  baseSha: string;
}
export interface RepairOutput {
  execution: RepairExecution;
  workspace: Workspace;
  subagentSessionId: string;
}

const stoppedEarly = (ctx: StageContext, taskId: string): NightGuardError =>
  makeError('TIRION_INTERRUPTED', 'the run was stopped before Tirion started', C, 'repair.start', {
    runId: ctx.runId,
    taskId,
  });

export class RepairStage implements StageExecutor<RepairInput, RepairOutput> {
  readonly stage = 'repair' as const;
  readonly agentId = 'repair' as const;
  constructor(
    private readonly runtime: OmegaRuntimeHandle,
    private readonly deps: { workspaces: WorkspaceManager; repair: RepairService; tirion: TirionAdapter },
    private readonly opts: {
      tirionTimeoutSec: number;
      secretEnv: string[];
      graceMs?: number;
      onSession?: (id: string) => void;
    },
  ) {}

  async run(input: RepairInput, ctx: StageContext): Promise<Result<RepairOutput>> {
    let workspace: Workspace;
    if (input.task.workspace) {
      workspace = input.task.workspace;
    } else {
      const ws = await this.deps.workspaces.create(input.task, input.baseSha);
      if (!ws.ok) return fail(ws.error);
      workspace = ws.value;
    }
    // Always, also after `create`: it returns the existing worktree when an earlier process was killed in the
    // middle of this repair, with that process's partial edits still in it.
    await this.deps.workspaces.reset(workspace);
    const prepared = await this.deps.repair.prepare(input.plan, workspace, ctx.attempt);
    if (!prepared.ok) return fail(prepared.error);
    const inv = prepared.value.invocation;
    const call = this.deps.tirion.buildArgs(inv);
    // F78: supervisor limit = tirion --timeout + 60 s grace (doc 01 §4.6).
    const timeoutMs = Math.round(this.opts.tirionTimeoutSec * 1000 + (this.opts.graceMs ?? 60_000));
    if (ctx.signal.aborted) return fail(stoppedEarly(ctx, input.task.taskId));
    let sessionId: string;
    try {
      sessionId = await this.runtime.startSubagent({
        profileId: 'repair',
        name: 'Tirion repair',
        command: call.command,
        args: call.args,
        task: call.stdin,
        timeoutMs,
        root: workspace.path,
        secretEnv: this.opts.secretEnv,
      });
    } catch (err) {
      return fail(
        toNightGuardError(err, 'TIRION_FAILED', C, 'repair.start', {
          runId: ctx.runId,
          taskId: input.task.taskId,
        }),
      );
    }
    this.opts.onSession?.(sessionId);
    const onAbort = () => void this.runtime.cancelSubagent(sessionId, 'shutdown').catch(() => undefined);
    ctx.signal.addEventListener('abort', onAbort, { once: true });
    if (ctx.signal.aborted) onAbort(); // the stop came while Tirion was starting: the event is over
    try {
      const outcome = await this.runtime.waitSubagent(sessionId);
      if (outcome.status === 'timed_out') {
        await ctx.emit({
          runId: ctx.runId,
          type: 'limit.exceeded',
          taskId: input.task.taskId,
          executionId: ctx.executionId,
          status: 'failed',
          data: { limit: 'tirionTimeoutSec', value: this.opts.tirionTimeoutSec, timeoutMs },
        });
      }
      const execution = await this.deps.repair.complete(inv, {
        status: outcome.status,
        exitCode: outcome.exitCode,
        stderr: outcome.stderr,
      });
      return ok({
        execution: { ...execution, omegaSessionId: sessionId },
        workspace,
        subagentSessionId: sessionId,
      });
    } catch (err) {
      return fail(
        toNightGuardError(err, 'TIRION_FAILED', C, 'repair.wait', {
          runId: ctx.runId,
          taskId: input.task.taskId,
        }),
      );
    } finally {
      ctx.signal.removeEventListener('abort', onAbort);
    }
  }
}

// ---------------------------------------------------------------- verify (verifier agent + pipeline)
export class VerifyStage implements StageExecutor<VerifyInputs, VerificationResult> {
  readonly stage = 'verify' as const;
  readonly agentId = 'verifier' as const;
  /** `maxRunDurationMs` covers the whole pipeline, which the agent runs as one tool call. */
  constructor(
    private readonly runtime: OmegaRuntimeHandle,
    private readonly opts: { maxRunDurationMs: number; limit?: string; activity?: AgentActivity },
  ) {}

  async run(input: VerifyInputs, ctx: StageContext): Promise<Result<VerificationResult>> {
    try {
      const run = await runDurableAgent(
        this.runtime,
        'verifier',
        `Verify repair ${input.execution.executionId} for task ${input.execution.taskId}.`,
        ctx,
        { ...input },
        this.opts,
      );
      if (!run.ok) return fail(run.error);
      const records = run.records;
      const result = lastOutput<VerificationResult>(records, 'run_verification');
      if (!result) return fail(missing('run_verification', 'verifier', records, ctx));
      if (result.taskId !== input.execution.taskId) {
        return fail(
          makeError('AGENT_RUN_FAILED', 'verification result is for another task', C, 'verify', {
            runId: ctx.runId,
          }),
        );
      }
      if (result.executionId !== ctx.executionId) {
        // Accepting it would leave the task pointing at a result nobody can find: no PR, no error until then.
        return fail(
          makeError(
            'AGENT_RUN_FAILED',
            `verification result is for execution ${result.executionId}, expected ${ctx.executionId}`,
            C,
            'verify',
            { runId: ctx.runId, taskId: result.taskId },
          ),
        );
      }
      return ok(result);
    } catch (err) {
      return fail(toNightGuardError(err, 'AGENT_RUN_FAILED', C, 'verify', { runId: ctx.runId }));
    }
  }
}

// ---------------------------------------------------------------- publish (no agent)
export interface PublishInput {
  task: Task; // must already be `accepted` (PrService guard, doc 03 §2)
  workspace: Workspace;
  verification: VerificationResult;
  commitMessage: string;
}
/** Result null: committed to the local repair branch only (`github.createPullRequests: false`). */
export class PublishStage implements StageExecutor<PublishInput, PullRequestRef | null> {
  readonly stage = 'publish' as const;
  readonly agentId = null;
  constructor(
    private readonly deps: { workspaces: WorkspaceManager; prs: PrService },
    private readonly opts: { createPullRequests?: boolean } = {},
  ) {}

  async run(input: PublishInput, ctx: StageContext): Promise<Result<PullRequestRef | null>> {
    try {
      const { workspaces, prs } = this.deps;
      // Local-only run that is resumed: the worktree goes away once its repair is committed, so it is done.
      if (this.opts.createPullRequests === false && (await workspaces.exists?.(input.workspace)) === false)
        return ok(null);
      await workspaces.commit(input.workspace, input.task, input.commitMessage, input.verification.revision);
      if (this.opts.createPullRequests === false) {
        await workspaces.remove(input.workspace).catch(() => undefined);
        return ok(null);
      }
      const pushed = await workspaces.push(input.workspace);
      if (!pushed.ok) return fail(pushed.error);
      const pr = await prs.createForAcceptedTask(input.task, input.verification);
      // The branch is pushed and has its pull request: the worktree is no longer needed. Without one it
      // stays, because `resume` publishes from it.
      if (pr.ok) await workspaces.remove(input.workspace).catch(() => undefined);
      return pr;
    } catch (err) {
      return fail(
        toNightGuardError(err, 'PR_CREATE_FAILED', C, 'publish', {
          runId: ctx.runId,
          taskId: input.task.taskId,
        }),
      );
    }
  }
}

// ---------------------------------------------------------------- report (reporter agent)
export interface ReportOutput {
  paths: string[];
  narrative?: string;
}
export class ReportStage implements StageExecutor<Record<string, never>, ReportOutput> {
  readonly stage = 'report' as const;
  readonly agentId = 'reporter' as const;
  constructor(
    private readonly runtime: OmegaRuntimeHandle,
    private readonly opts: { maxRunDurationMs: number; activity?: AgentActivity },
  ) {}

  async run(_input: Record<string, never>, ctx: StageContext): Promise<Result<ReportOutput>> {
    try {
      const run = await runDurableAgent(
        this.runtime,
        'reporter',
        `Write the morning report for run ${ctx.runId}.`,
        ctx,
        {},
        this.opts,
      );
      if (!run.ok) return fail(run.error);
      const records = run.records;
      const rendered = lastOutput<ReportOutput>(records, 'render_report');
      if (!rendered) return fail(missing('render_report', 'reporter', records, ctx));
      return ok(rendered);
    } catch (err) {
      return fail(toNightGuardError(err, 'AGENT_RUN_FAILED', C, 'report', { runId: ctx.runId }));
    }
  }
}
