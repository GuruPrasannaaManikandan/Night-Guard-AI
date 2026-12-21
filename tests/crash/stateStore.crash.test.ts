import { spawn } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FileStateStore } from '../../src/persistence/FileStateStore.js';
import { RUN, tmpDir } from '../helpers/fixtures.js';

const ITER = Number(process.env.NG_CRASH_ITERATIONS ?? 10); // spec: 50 on the six-hour host
const tsx = path.resolve('node_modules/tsx/dist/cli.mjs');

function runAndKill(dir: string, afterMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [tsx, 'tests/crash/stateWorker.ts', dir], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    child.stdout.once('data', () => setTimeout(() => child.kill('SIGKILL'), afterMs));
    child.on('exit', (code, sig) => (sig === 'SIGKILL' || code === 0 ? resolve() : reject(new Error(`worker exited ${code}: ${err}`))));
  });
}

describe('FileStateStore atomicity under SIGKILL (F63)', () => {
  it(`every load after a random kill is valid (${ITER} iterations)`, async () => {
    const dir = tmpDir('ng-crash-');
    let prevTasks = 0;
    for (let i = 0; i < ITER; i++) {
      await runAndKill(dir, 20 + Math.floor(Math.random() * 300));
      const s = new FileStateStore({ runsDir: dir });
      const r = await s.load(RUN);
      if (!r.ok) throw new Error(`iteration ${i}: ${r.error.code} ${r.error.message}`);
      const n = Object.keys(r.value.tasks).length;
      expect(n).toBeGreaterThanOrEqual(prevTasks); // never lost committed work
      prevTasks = n;
      let last = 0;
      for await (const e of s.readEvents(RUN)) { expect(e.seq).toBe(last + 1); last = e.seq; }
      const cp = await s.latestCheckpoint(RUN);
      if (cp) expect(cp.seq).toBeGreaterThan(0);
    }
  }, 600_000);
});
