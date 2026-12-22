/**
 * Spike V-OM-03 (doc 01 §2.1): Omega SubagentSupervisor + LocalSandbox launching a CLI process.
 * Runs a small node script standing in for `tirion` (the real binary is Chetan's spike), reading the
 * task from stdin, and checks success, non-zero exit and timeout on this host.
 *
 * Run: node --experimental-strip-types spikes/omega-subagent.ts
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FileSubagentSessionStore,
  LocalSandbox,
  SubagentSupervisor,
  createShellSubagentProfile,
} from '@future-agi/omega-core';

const root = mkdtempSync(join(tmpdir(), 'ng-spike-'));
const supervisor = new SubagentSupervisor({
  store: new FileSubagentSessionStore(join(root, 'sessions.json')),
});
const sandbox = new LocalSandbox({ mode: 'local', root, inheritEnv: false });

async function runCase(label: string, script: string, timeoutMs: number): Promise<void> {
  const profile = createShellSubagentProfile({
    id: 'repair',
    name: 'Tirion repair (spike)',
    command: process.execPath,
    args: ['-e', script],
    timeoutMs,
  });
  const started = await supervisor.start({ task: `task for ${label}`, profile, sandbox });
  const done = await supervisor.wait(started.id);
  console.log(
    label,
    JSON.stringify({
      status: done.status,
      exitCode: done.result?.exitCode,
      timedOut: done.result?.timedOut,
      stdout: done.result?.stdout.trim(),
      stderr: done.result?.stderr.trim().slice(0, 200),
      error: done.error,
    }),
  );
}

await runCase(
  'success',
  "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{console.log('got:'+s.trim())})",
  10_000,
);
await runCase('failure', "console.error('boom');process.exit(1)", 10_000);
await runCase('timeout', 'setTimeout(()=>{}, 60000)', 1_000);
supervisor.dispose();
