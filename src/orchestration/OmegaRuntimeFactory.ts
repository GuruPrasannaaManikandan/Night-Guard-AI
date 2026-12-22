/**
 * OmegaRuntimeFactory — F39 Agent Initialisation (doc 01 §4.1, F39).
 * Builds the real Omega runtime (4 agents + the repair subagent profile), runs a liveness probe through
 * Omega, registers all five agents with AgentStatusTracker and emits `agent.initialised` per agent.
 * Any failure ⇒ OMEGA_INIT_FAILED and no agent is reported idle (the session stays `failed_to_start`).
 */
import type { NightGuardError, Result, RunId } from '../contracts/common.js';
import type { EventBus } from '../contracts/events.js';
import type { AgentDescriptor } from '../contracts/orchestration.js';
import { AGENT_DESCRIPTORS, LLM_AGENT_DEFINITIONS } from '../agents/definitions.js';
import { withScope } from '../agents/scope.js';
import { fail, makeError, ok, toNightGuardError } from '../core/errors.js';
import type { AgentToolset, OmegaProvider, OmegaRuntimeHandle } from '../runtime/omega.js';
import type { AgentStatusTracker } from './AgentStatusTracker.js';

const C = 'orchestration/OmegaRuntimeFactory';
const PROBE_INPUT = 'Health check. Do not call any tools. Reply with exactly: OK';

export interface OrchestrationConfig {
  model: string; // OMEGA_MODEL ?? config.omega.model
  storeDir: string;
  maxRunDurationMs: number;
  probeTimeoutMs?: number; // default 30 s (doc 01 §4.1)
  /** Tests only: deterministic Omega providers (omega-core/testing). Production uses createProviderFromModel. */
  providers?: OmegaProvider[];
}

export interface InitialisedRuntime {
  handle: OmegaRuntimeHandle;
  agents: readonly AgentDescriptor[];
  initialisedAt: string;
}

function initError(message: string, cause?: unknown, runId?: RunId): NightGuardError {
  return makeError('OMEGA_INIT_FAILED', message, C, 'create', {
    ...(runId ? { runId } : {}),
    ...(cause ? { cause } : {}),
  });
}

async function probe(handle: OmegaRuntimeHandle, runId: RunId, timeoutMs: number): Promise<Result<string>> {
  try {
    const { value } = await withScope(
      { runId, workItemId: runId, executionId: `probe-${runId}`, inputs: {} },
      () =>
        handle.runAgent('reporter', PROBE_INPUT, { maxHandoffs: 0, signal: AbortSignal.timeout(timeoutMs) }),
    );
    if (!value.content.trim())
      return fail(initError('liveness probe returned an empty answer', undefined, runId));
    return ok(value.content.trim());
  } catch (err) {
    return fail(
      initError(`liveness probe failed: ${err instanceof Error ? err.message : String(err)}`, err, runId),
    );
  }
}

export class OmegaRuntimeFactory {
  /** Builds and probes without registering agents or emitting events (used by `nightguard doctor`). */
  static async probe(cfg: OrchestrationConfig, toolset: AgentToolset, runId: RunId): Promise<Result<string>> {
    const built = await OmegaRuntimeFactory.build(cfg, toolset, runId);
    if (!built.ok) return built;
    try {
      return await probe(built.value, runId, cfg.probeTimeoutMs ?? 30_000);
    } finally {
      await built.value.dispose();
    }
  }

  /** Omega takes seconds to load, so it is loaded only when a run or `doctor` needs it. */
  private static async build(
    cfg: OrchestrationConfig,
    toolset: AgentToolset,
    runId: RunId,
  ): Promise<Result<OmegaRuntimeHandle>> {
    if (!cfg.model?.trim() && !cfg.providers?.length) {
      return fail(initError('no Omega model configured (set OMEGA_MODEL or omega.model)', undefined, runId));
    }
    try {
      const { buildOmega } = await import('../runtime/omega.js');
      return ok(
        buildOmega(
          {
            model: cfg.model,
            storeDir: cfg.storeDir,
            maxRunDurationMs: cfg.maxRunDurationMs,
            ...(cfg.providers ? { providers: cfg.providers } : {}),
          },
          LLM_AGENT_DEFINITIONS,
          toolset,
        ),
      );
    } catch (err) {
      return fail(toNightGuardError(err, 'OMEGA_INIT_FAILED', C, 'build', { runId }));
    }
  }

  constructor(private readonly deps: { bus: EventBus; tracker: AgentStatusTracker; now?: () => Date }) {}

  async create(
    runId: RunId,
    cfg: OrchestrationConfig,
    toolset: AgentToolset,
  ): Promise<Result<InitialisedRuntime>> {
    const ids = AGENT_DESCRIPTORS.map((d) => d.agentId);
    await this.deps.tracker.register(ids);
    const built = await OmegaRuntimeFactory.build(cfg, toolset, runId);
    const probed = built.ok ? await probe(built.value, runId, cfg.probeTimeoutMs ?? 30_000) : built;
    if (!probed.ok) {
      const error = { ...probed.error, code: 'OMEGA_INIT_FAILED' as const, runId };
      for (const id of ids) {
        await this.deps.tracker.set(id, 'failed', { error });
        await this.deps.bus.emit({
          runId,
          type: 'agent.failed',
          agentId: id,
          status: 'failed',
          error,
          data: { agentId: id, stage: 'init' },
        });
      }
      if (built.ok) await built.value.dispose();
      return fail(error);
    }
    const handle = (built as { ok: true; value: OmegaRuntimeHandle }).value;
    const initialisedAt = (this.deps.now ?? (() => new Date()))().toISOString();
    for (const d of AGENT_DESCRIPTORS) {
      await this.deps.tracker.set(d.agentId, 'idle');
      await this.deps.bus.emit({
        runId,
        type: 'agent.initialised',
        agentId: d.agentId,
        status: 'succeeded',
        data: {
          agentId: d.agentId,
          to: 'idle',
          role: d.role,
          omegaKind: d.omegaKind,
          model: handle.model,
          tools: d.tools,
        },
      });
    }
    return ok({
      handle,
      agents: AGENT_DESCRIPTORS.map((d) => ({ ...d, model: handle.model })),
      initialisedAt,
    });
  }
}
