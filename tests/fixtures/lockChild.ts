/**
 * F75 multi-process lock test child: one process = one real pid competing for the repository lock.
 * argv: <locksDir> <repositoryId> <holdMs> <startAtEpochMs | 0 = wait for a line on stdin>
 * Prints one JSON line { pid, ok, code?, runId } and holds the lock for holdMs before releasing it.
 */
import { SessionManager } from '../../src/runtime/SessionManager.js';

const [locksDir, repositoryId, holdMs, startAt] = process.argv.slice(2) as [string, string, string, string];
const sm = new SessionManager({
  store: {
    createRun: async (s) => ({ session: s }) as never,
    load: async () => ({ ok: false }) as never,
    update: async () => undefined as never,
    listRuns: async () => [] as never,
  },
  bus: { emit: async (e) => e as never, subscribe: () => () => undefined },
  locksDir,
});
// Barrier: report ready, then wait for the parent's "go" line on stdin (startAt = 0), so every child is
// loaded before any of them tries the lock; or wait until startAt (epoch ms) when it is given.
if (Number(startAt) === 0) {
  process.stdout.write('ready\n');
  await new Promise<void>((res) => process.stdin.once('data', () => res()));
  process.stdin.pause();
} else {
  await new Promise((r) => setTimeout(r, Math.max(0, Number(startAt) - Date.now())));
}
const r = await sm.create({ repositoryId, baseSha: 'abc', options: {} as never, configHash: 'h' });
const acquiredAt = performance.timeOrigin + performance.now();
let releasedAt: number | undefined;
if (r.ok) {
  await new Promise((res) => setTimeout(res, Number(holdMs)));
  releasedAt = performance.timeOrigin + performance.now(); // taken before the release: a safe upper bound
  await sm.release(repositoryId, r.value.runId);
}
process.stdout.write(
  JSON.stringify({
    pid: process.pid,
    ok: r.ok,
    acquiredAt,
    releasedAt,
    ...(r.ok ? { runId: r.value.runId } : { code: r.error.code }),
  }) + '\n',
);
