/**
 * F75 multi-process lock test child: one process = one real pid competing for the repository lock.
 * argv: <locksDir> <repositoryId> <holdMs> <startAtEpochMs>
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
// Start every child at the same instant so their acquires really race.
await new Promise((r) => setTimeout(r, Math.max(0, Number(startAt) - Date.now())));
const r = await sm.create({ repositoryId, baseSha: 'abc', options: {} as never, configHash: 'h' });
process.stdout.write(
  JSON.stringify({
    pid: process.pid,
    ok: r.ok,
    ...(r.ok ? { runId: r.value.runId } : { code: r.error.code }),
  }) + '\n',
);
if (r.ok) {
  await new Promise((res) => setTimeout(res, Number(holdMs)));
  await sm.release(repositoryId, r.value.runId);
}
