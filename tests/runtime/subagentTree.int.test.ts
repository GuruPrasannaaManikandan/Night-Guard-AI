/** Cancelling or timing out a coding agent also ends what it started (a shell, a test run). Real processes. */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { functionModel } from '@future-agi/omega-core/testing';
import { expect, it } from 'vitest';
import { buildOmega } from '../../src/runtime/omega.js';
import { isPidAlive } from '../../src/runtime/SessionManager.js';

async function until(what: () => boolean, ms = 10_000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50)))
    if (what()) return true;
  return false;
}

it.each([
  ['cancelled', 60_000],
  ['timed_out', 3_000],
] as const)(
  '%s: no process is left',
  async (status, timeoutMs) => {
    const root = mkdtempSync(join(tmpdir(), 'ng-tree-'));
    const pidFile = join(root, 'pid');
    writeFileSync(
      join(root, 'agent.mjs'),
      `import { writeFileSync } from 'node:fs';
     writeFileSync('pid', String(process.pid));
     setInterval(() => {}, 1000);`,
    );
    const omega = buildOmega(
      {
        model: '',
        storeDir: join(root, 'omega'),
        maxRunDurationMs: 60_000,
        providers: [functionModel({ respond: () => 'unused' })],
      },
      [],
      { scout: [], planner: [], verifier: [], reporter: [] },
    );
    const id = await omega.startSubagent({
      profileId: 'agent',
      name: 'agent',
      command: process.execPath,
      args: [join(root, 'agent.mjs')],
      task: 'work',
      timeoutMs,
      root,
      secretEnv: [],
    });
    expect(await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8') !== '')).toBe(true);
    const started = Number(readFileSync(pidFile, 'utf8'));
    expect(isPidAlive(started)).toBe(true);
    if (status === 'cancelled') await omega.cancelSubagent(id, 'test');
    expect((await omega.waitSubagent(id)).status).toBe(status);
    const gone = await until(() => !isPidAlive(started), 5_000);
    if (!gone) process.kill(started);
    expect(gone).toBe(true);
    await omega.dispose();
  },
  30_000,
);
