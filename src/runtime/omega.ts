/**
 * The ONLY module that imports @future-agi/omega-core (doc 01 §1.1, R-02). Written against the installed,
 * pinned 1.9.0 typings and the spikes in docs/evidence/spikes/ (V-OM-01..04):
 *   - createOmega({ providers, agents }) / agent({ id, name, instructions, model, tools, handoffs })
 *   - app.run(id, input, { maxHandoffs, signal, onAgentStart, onAgentEnd, onHandoff }) → RunOutput with
 *     metadata.handoffChain on a routed run (hooks only observe: a throw is swallowed, D18)
 *   - DurableRunController({ runtime: app.runtime, store, maxRunDurationMs }).submit(agent.spec, …) + dispatch
 *   - SubagentSupervisor + createShellSubagentProfile + LocalSandbox; statuses succeeded|failed|timed_out|cancelled
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import {
  DurableRunController,
  FileDurableRunStore,
  FileSubagentSessionStore,
  LocalSandbox,
  SubagentSupervisor,
  agent,
  createOmega,
  createProviderFromModel,
  createShellSubagentProfile,
  tool,
} from '@future-agi/omega-core';
import type { ModelProvider, OmegaAgent, OmegaApp, RunOutput, ToolDefinition } from '@future-agi/omega-core';
import type { AgentId } from '../contracts/common.js';

/** NightGuard-side tool shape; converted to Omega `tool()` here so no other module imports Omega. */
export interface AgentTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>; // JSON Schema object
  execute(input: Record<string, unknown>): Promise<unknown>;
}

export type LlmAgentId = Exclude<AgentId, 'repair'>;
export type AgentToolset = Record<LlmAgentId, AgentTool[]>;

export interface LlmAgentDefinition {
  id: LlmAgentId;
  name: string;
  instructions: string;
  handoffs?: LlmAgentId[];
}

/** Opaque provider handle: tests pass Omega's scripted providers through this without importing Omega. */
export type OmegaProvider = ModelProvider;

export interface OmegaBuildConfig {
  model: string; // OMEGA_MODEL ?? config.omega.model, `vendor:model`
  storeDir: string; // .nightguard/omega
  maxRunDurationMs: number;
  /** Test/advanced override: providers to register instead of createProviderFromModel(model). */
  providers?: OmegaProvider[];
}

export interface LifecycleHooks {
  onAgentStart?: (agentId: string, hop: number, chain: readonly string[]) => void | Promise<void>;
  onAgentEnd?: (
    agentId: string,
    status: 'completed' | 'handoff' | 'error',
    handoffTo?: string,
  ) => void | Promise<void>;
  onHandoff?: (from: string, to: string) => void | Promise<void>;
}

export interface AgentRunResult {
  agentId: string;
  content: string;
  handoffChain: string[];
  omegaRunId: string;
  traceId: string;
  toolCalls: number;
}

export interface DurableRunResult {
  durableRunId: string;
  /** queued | running | paused | waiting_for_input | succeeded | failed | cancelled (Omega DurableRunStatus) */
  status: string;
  content?: string;
  error?: string;
  /** Omega runtime run id of the dispatch (RunOutput.id), when it ran. */
  runtimeRunId?: string;
}

export interface DurableSubmitOptions {
  metadata: Record<string, string>;
  signal?: AbortSignal;
  /** Per-dispatch deadline (F78: omega.maxRunDurationMs); default: the controller's maxRunDurationMs. */
  maxDurationMs?: number;
}

export interface SubagentLaunch {
  profileId: string;
  name: string;
  command: string;
  args: string[];
  task: string; // sent on stdin by Omega
  timeoutMs: number;
  root: string; // sandbox root = the worktree
  secretEnv: string[]; // provider key NAMES only, never GITHUB_TOKEN / SONAR_TOKEN
  env?: Record<string, string>;
}

export interface SubagentOutcome {
  sessionId: string;
  status: 'succeeded' | 'failed' | 'timed_out' | 'cancelled';
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs?: number;
}

export interface OmegaRuntimeHandle {
  readonly model: string;
  readonly storeDir: string;
  runAgent(
    agentId: LlmAgentId,
    input: string,
    opts?: { maxHandoffs?: number; signal?: AbortSignal; hooks?: LifecycleHooks },
  ): Promise<AgentRunResult>;
  /** F40: DurableRunController.submit — the durable run id exists before the agent runs. */
  submitDurable(agentId: LlmAgentId, input: string, opts: DurableSubmitOptions): Promise<string>;
  /** Runs a submitted durable run in this process and returns its final record. */
  dispatchDurable(durableRunId: string): Promise<DurableRunResult>;
  startSubagent(launch: SubagentLaunch): Promise<string>;
  waitSubagent(sessionId: string): Promise<SubagentOutcome>;
  cancelSubagent(sessionId: string, reason: string): Promise<void>;
  dispose(): Promise<void>;
}

type SandboxCommand = Parameters<LocalSandbox['run']>[0];
/** Omega's hook to learn the process id of a command (sandbox.js, 1.9.0). */
const SPAWN_OBSERVER = Symbol.for('omega.sandbox.spawn-observer');

/**
 * Omega ends the whole process group of a command on POSIX, but on Windows only the process it started. What a
 * coding agent had started (a shell, a test run) would go on working in the worktree. Here the whole tree ends,
 * before Omega ends its root: afterwards the children could no longer be found.
 */
class TreeSandbox extends LocalSandbox {
  override async run(command: SandboxCommand): ReturnType<LocalSandbox['run']> {
    if (process.platform !== 'win32') return super.run(command);
    let pid: number | undefined;
    let timedOut = false;
    const endTree = () => {
      if (pid !== undefined)
        spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    };
    const observed = { ...command, [SPAWN_OBSERVER]: (s: { pid?: number }) => void (pid = s.pid) };
    const { signal, timeoutMs } = command;
    const timer = timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          endTree();
        }, timeoutMs * 0.99)
      : undefined;
    signal?.addEventListener('abort', endTree, { once: true });
    process.once('exit', endTree);
    try {
      const result = await super.run(observed);
      return timedOut ? { ...result, timedOut } : result;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', endTree);
      process.off('exit', endTree);
    }
  }
}

const toOmegaTool = (t: AgentTool): ToolDefinition =>
  tool({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema as never,
    execute: async (input: Record<string, unknown>) => {
      const { callId: _callId, ...args } = input; // Omega appends callId to the arguments
      const out = await t.execute(args);
      return JSON.parse(JSON.stringify(out ?? null)) as never;
    },
  }) as ToolDefinition;

/** Builds the Omega app (4 LLM agents), the durable controller and the subagent supervisor. */
export function buildOmega(
  cfg: OmegaBuildConfig,
  definitions: readonly LlmAgentDefinition[],
  toolset: AgentToolset,
): OmegaRuntimeHandle {
  // An empty `providers` array means "no override" (it used to read `.id` of undefined).
  const custom = cfg.providers?.length ? cfg.providers : undefined;
  if (!custom && !cfg.model?.trim()) throw new Error('no Omega model configured and no providers given');
  const providers = custom ?? [createProviderFromModel(cfg.model)];
  const modelId = custom ? (custom[0] as ModelProvider).id : cfg.model;
  const agents = new Map<LlmAgentId, OmegaAgent>();
  for (const d of definitions) {
    agents.set(
      d.id,
      agent({
        id: d.id,
        name: d.name,
        instructions: d.instructions,
        model: modelId,
        tools: toolset[d.id].map(toOmegaTool),
        ...(d.handoffs?.length ? { handoffs: d.handoffs } : {}),
      }),
    );
  }
  const app: OmegaApp = createOmega({ providers, agents: [...agents.values()] });
  const durable = new DurableRunController({
    runtime: app.runtime,
    store: new FileDurableRunStore(join(cfg.storeDir, 'runs.json')),
    maxRunDurationMs: cfg.maxRunDurationMs,
  });
  const supervisor = new SubagentSupervisor({
    store: new FileSubagentSessionStore(join(cfg.storeDir, 'subagent-sessions.json')),
  });

  return {
    model: cfg.model,
    storeDir: cfg.storeDir,
    async runAgent(agentId, input, opts = {}) {
      let toolCalls = 0;
      const h = opts.hooks ?? {};
      const out: RunOutput = await app.run(agentId, input, {
        maxHandoffs: opts.maxHandoffs ?? 0,
        ...(opts.signal ? { signal: opts.signal } : {}),
        onAgentStart: (c) => h.onAgentStart?.(c.agentId, c.hop, c.chain),
        onAgentEnd: (c, o) => {
          toolCalls += o.toolCalls;
          return h.onAgentEnd?.(c.agentId, o.status, o.handoffTo);
        },
        onHandoff: (_c, ev) => h.onHandoff?.(ev.from, ev.to),
      });
      const chain = (out as { metadata?: { handoffChain?: unknown } }).metadata?.handoffChain;
      return {
        agentId: out.agentId,
        content: typeof out.content === 'string' ? out.content : JSON.stringify(out.content),
        handoffChain: Array.isArray(chain) ? chain.map(String) : [out.agentId],
        omegaRunId: out.id,
        traceId: out.traceId,
        toolCalls,
      };
    },
    async submitDurable(agentId, input, opts) {
      const a = agents.get(agentId);
      if (!a) throw new Error(`agent ${agentId} is not registered with Omega`);
      const submitted = await durable.submit(
        a.spec,
        { input, ...(opts.signal ? { signal: opts.signal } : {}) },
        { metadata: opts.metadata, ...(opts.maxDurationMs ? { maxDurationMs: opts.maxDurationMs } : {}) },
      );
      return submitted.id;
    },
    async dispatchDurable(durableRunId) {
      const done = await durable.dispatch(durableRunId);
      const content = done.output?.content;
      return {
        durableRunId: done.id,
        status: done.status,
        ...(content !== undefined
          ? { content: typeof content === 'string' ? content : JSON.stringify(content) }
          : {}),
        ...(done.error ? { error: done.error } : {}),
        ...(done.runtimeRunId ? { runtimeRunId: done.runtimeRunId } : {}),
      };
    },
    async startSubagent(l) {
      const profile = createShellSubagentProfile({
        id: l.profileId,
        name: l.name,
        command: l.command,
        args: l.args,
        timeoutMs: l.timeoutMs,
        ...(l.env ? { env: l.env } : {}),
      });
      const sandbox = new TreeSandbox({
        mode: 'local',
        root: l.root,
        inheritEnv: false,
        secretEnv: l.secretEnv,
      });
      const rec = await supervisor.start({ task: l.task, profile, sandbox });
      return rec.id;
    },
    async waitSubagent(sessionId) {
      const rec = await supervisor.wait(sessionId);
      const status = rec.status as SubagentOutcome['status'];
      return {
        sessionId,
        status,
        exitCode: rec.result?.exitCode ?? null,
        stdout: rec.result?.stdout ?? '',
        stderr: rec.result?.stderr ?? rec.error ?? '',
        ...(rec.result?.durationMs !== undefined ? { durationMs: rec.result.durationMs } : {}),
      };
    },
    async cancelSubagent(sessionId, reason) {
      await supervisor.cancel(sessionId, reason);
    },
    async dispose() {
      supervisor.dispose();
    },
  };
}
