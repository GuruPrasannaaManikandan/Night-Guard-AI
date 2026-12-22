/**
 * Spike V-OM-04 (doc 01 §2.1): is in-process DurableRunController.submit + dispatch enough (no worker)?
 * One agent with one tool, scripted model, FileDurableRunStore in a temp dir.
 *
 * Run: node --experimental-strip-types spikes/omega-durable.ts
 */
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DurableRunController, FileDurableRunStore, agent, createOmega, tool } from '@future-agi/omega-core';
import { scriptedModel } from '@future-agi/omega-core/testing';

const root = mkdtempSync(join(tmpdir(), 'ng-durable-'));
const calls: unknown[] = [];
const getSummary = tool({
  name: 'get_run_summary',
  description: 'Return the run summary.',
  inputSchema: { type: 'object', properties: { runId: { type: 'string' } }, required: ['runId'] },
  execute: async (input: { runId: string }) => {
    calls.push(input);
    return { runId: input.runId, accepted: 1 };
  },
});
const model = scriptedModel({
  id: 'scripted',
  turns: [
    { toolCalls: [{ id: 'c1', name: 'get_run_summary', arguments: { runId: 'ng-x' } }] },
    'one task accepted',
  ],
});
const reporter = agent({
  id: 'reporter',
  name: 'Reporting',
  instructions: 'Report.',
  model: 'scripted',
  tools: [getSummary],
});
const app = createOmega({ providers: [model], agents: [reporter] });
const storePath = join(root, 'runs.json');
const durable = new DurableRunController({
  runtime: app.runtime,
  store: new FileDurableRunStore(storePath),
  maxRunDurationMs: 30_000,
});
const submitted = await durable.submit(
  reporter.spec,
  { input: 'summarise ng-x' },
  { metadata: { executionId: 'x-1' } },
);
console.log('submitted', submitted.id, submitted.status);
const done = await durable.dispatch(submitted.id);
console.log('dispatched', done.status, JSON.stringify(done.output?.content), 'error=', done.error);
console.log('tool calls', JSON.stringify(calls));
// The store file is encrypted at rest (OMEGA_STORE_KEY or Omega's home store.key); print its header only.
console.log('store header', readFileSync(storePath, 'utf8').split('\n')[0]?.split(' ').slice(0, 3).join(' '));
