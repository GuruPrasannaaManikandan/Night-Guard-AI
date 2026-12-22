/**
 * TEST-ONLY deterministic model for the REAL Omega runtime (omega-core/testing functionModel).
 * Per agent it calls that agent's tools in order, then answers; the scout hands off to the planner.
 * The runtime, tool execution, handoff routing and hooks are Omega's own — only the model is scripted.
 */
import { functionModel } from '@future-agi/omega-core/testing';
import type { ScriptedReply } from '@future-agi/omega-core/testing';
import type { ModelRequest } from '@future-agi/omega-core';
import { TOOL_NAMES } from '../../src/agents/definitions.js';

export interface ScriptOptions {
  /** agent id → tools to call (default: all of its tools in order) */
  tools?: Partial<Record<string, readonly string[]>>;
  /** scout hands off natively (default true) */
  scoutHandsOff?: boolean;
  /** throw from the model for these agents */
  failAgents?: string[];
  /** delay every model turn of these agents (ms), honouring the request's abort signal */
  delayMs?: Partial<Record<string, number>>;
  id?: string;
}

const calledTools = (req: ModelRequest): string[] =>
  req.messages.filter((m) => m.role === 'assistant').flatMap((m) => (m.toolCalls ?? []).map((c) => c.name));

export function nightguardModel(opts: ScriptOptions = {}) {
  let n = 0;
  return functionModel({
    id: opts.id ?? 'scripted',
    respond: async (req): Promise<ScriptedReply | string | Error> => {
      const agentId = req.agent.id;
      const delay = opts.delayMs?.[agentId];
      if (delay) await new Promise((r) => setTimeout(r, delay));
      if (opts.failAgents?.includes(agentId)) return new Error(`model unavailable for ${agentId}`);
      const last = req.messages.at(-1);
      if (typeof last?.content === 'string' && last.content.includes('Health check')) return 'OK';
      const plan = opts.tools?.[agentId] ?? (TOOL_NAMES as Record<string, readonly string[]>)[agentId] ?? [];
      const done = calledTools(req);
      const next = plan.find((t) => !done.includes(t));
      if (next) {
        n += 1;
        const args: Record<string, string> =
          next === 'render_report' ? { narrative: 'Deterministic test narrative.' } : {};
        return { content: '', toolCalls: [{ id: `call-${n}`, name: next, arguments: args }] };
      }
      if (agentId === 'scout' && opts.scoutHandsOff !== false) {
        return {
          content: 'scan complete',
          handoff: { toAgentId: 'planner', reason: 'scan complete', payload: {} },
        } as ScriptedReply;
      }
      return `${agentId} done`;
    },
  });
}
