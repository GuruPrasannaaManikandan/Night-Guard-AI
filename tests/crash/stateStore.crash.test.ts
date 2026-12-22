import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { FileStateStore } from '../../src/persistence/FileStateStore.js';
import { RUN_ID } from '../fakes/fixtures.js';
import { tmpDir } from '../helpers/deeraj.js';

const ITER = Number(process.env.NG_CRASH_ITERATIONS ?? 10); // doc 03 §10: 50 on the six-hour host

function runAndKill(dir: string, afterMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        '--experimental-transform-types',
        '--no-warnings',
        '--import',
        './tests/crash/register.mjs',
        'tests/crash/stateWorker.ts',
        dir,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let err = '';
    child.stderr.on('data', (d) => (err += d));
    child.stdout.once('data', () => setTimeout(() => child.kill('SIGKILL'), afterMs));
    child.on('exit', (code, sig) =>
      sig === 'SIGKILL' || code === 0 ? resolve() : reject(new Error(`worker exited ${code}: ${err}`)),
    );
  });
}

describe('FileStateStore atomicity under SIGKILL (F63)', () => {
  it(`every load after a random kill is valid (${ITER} iterations)`, async () => {
    const dir = tmpDir('ng-crash-');
    let prev = 0;
    for (let i = 0; i < ITER; i++) {
      await runAndKill(dir, 20 + Math.floor(Math.random() * 300));
      const s = new FileStateStore({ runsDir: dir });
      const r = await s.load(RUN_ID);
      if (!r.ok) throw new Error(`iteration ${i}: ${r.error.code} ${r.error.message}`);
      const n = Object.keys(r.value.tasks).length;
      expect(n).toBeGreaterThanOrEqual(prev); // committed work is never lost
      prev = n;
      let last = 0;
      for await (const e of s.readEvents(RUN_ID)) {
        expect(e.seq).toBe(last + 1);
        last = e.seq;
      }
    }
    expect(prev).toBeGreaterThan(0);
  }, 600_000);
});
