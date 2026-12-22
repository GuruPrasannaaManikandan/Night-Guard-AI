/**
 * Spike V-OM-01 / V-OM-02 (doc 01 §2.1): real Omega app, two real agents, one routed handoff.
 * The model is Omega's own scripted provider, so the run needs no key and no network; the runtime,
 * agent registry, handoff routing, approval and lifecycle hooks are Omega's real code paths.
 *
 * Run: node --experimental-strip-types spikes/omega-handoff.ts
 */
import { agent, createOmega } from '@future-agi/omega-core';
import { scriptedModel } from '@future-agi/omega-core/testing';

const model = scriptedModel({
  id: 'scripted',
  turns: [
    { content: 'scan ok', handoff: { toAgentId: 'planner', reason: 'scan complete', payload: { files: 3 } } },
    'planned 2 tasks',
  ],
});

const app = createOmega({
  providers: [model],
  agents: [
    agent({
      id: 'scout',
      name: 'Repository Scout',
      instructions: 'Scout.',
      model: 'scripted',
      handoffs: ['planner'],
    }),
    agent({ id: 'planner', name: 'Intelligence and Planning', instructions: 'Plan.', model: 'scripted' }),
  ],
});

const seen: string[] = [];
const result = await app.run('scout', 'start', {
  maxHandoffs: 1,
  onAgentStart: (c) =>
    void seen.push(`start ${c.agentId} hop=${c.hop} chain=${c.chain.join('>')} run=${c.runId}`),
  onAgentEnd: (c, o) => void seen.push(`end ${c.agentId} status=${o.status} to=${o.handoffTo ?? '-'}`),
  onHandoff: (c, h) => void seen.push(`handoff ${h.from}->${h.to} hop=${c.hop}`),
});

console.log(seen.join('\n'));
const r = result as unknown as Record<string, unknown>;
console.log(
  JSON.stringify(
    {
      agentId: r.agentId,
      content: r.content,
      handoff: r.handoff,
      metadata: r.metadata,
      keys: Object.keys(r),
    },
    null,
    2,
  ),
);
console.log('model calls', model.calls);
