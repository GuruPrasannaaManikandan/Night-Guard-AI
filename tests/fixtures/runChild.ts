/**
 * Child process for the runSession integration tests: a real `nightguard run` stand-in that calls
 * runSession with the real process (real signals, real stdin = whatever the parent gave it), the real
 * Omega runtime (scripted model), the fake services and FileMirrorStore (test-only, file-visible state).
 * argv: <root> [--internal-child --run-id <id>]   env NG_CHILD: JSON { tirionScript?, heartbeatMs?, repo? }
 * Writes runs/<runId>/outcome.json and exits with the outcome's exit code.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DefaultEventBus } from '../../src/orchestration/EventBus.js';
import { runSession } from '../../src/orchestration/runSession.js';
import { resolveLimits } from '../../src/runtime/limits.js';
import { FileMirrorStore } from '../fakes/FileMirrorStore.js';
import { REDACTOR, session as fixtureSession } from '../fakes/fixtures.js';
import { nightguardModel } from '../fakes/omegaModels.js';
import { fakeServices, issue } from '../fakes/services.js';

const root = process.argv[2] as string;
const i = process.argv.indexOf('--run-id');
const runId = i > 0 ? process.argv[i + 1] : undefined;
const cfg = JSON.parse(process.env.NG_CHILD ?? '{}') as {
  tirionScript?: string;
  heartbeatMs?: number;
  repo?: string;
};
const runsDir = join(root, 'runs');
const store = new FileMirrorStore(runsDir);
const bus = new DefaultEventBus({ store, redactor: REDACTOR });
const out = await runSession({
  session: {
    repositoryId: cfg.repo ?? 'abcdef123456',
    baseSha: 'b'.repeat(40),
    options: { ...fixtureSession().options, detach: runId !== undefined },
    configHash: 'h',
    ...(runId ? { runId: runId as never } : {}),
  },
  store,
  bus,
  locksDir: join(root, 'locks'),
  runsDir,
  heartbeatIntervalMs: cfg.heartbeatMs ?? 100,
  stopPollMs: 50,
  prepare: {
    services: fakeServices(store, {
      issues: [issue('A')],
      ...(cfg.tirionScript ? { tirionScript: cfg.tirionScript } : {}),
    }),
    omega: {
      model: 'scripted',
      storeDir: join(root, 'omega'),
      maxRunDurationMs: 30_000,
      providers: [nightguardModel()],
    },
    limits: resolveLimits({
      limits: {
        maxConcurrentTasks: 1,
        maxTasksPerRun: 5,
        maxAttempts: 2,
        maxDurationMinutes: 30,
        rediscoverEveryMinutes: 60,
        stopWhenIdle: true,
      },
    }),
    tirionSecretEnv: [],
    discoverInputs: { repositoryPath: '/repo', exclude: [] },
  },
});
if (out.runId)
  writeFileSync(join(runsDir, out.runId, 'outcome.json'), JSON.stringify({ ...out, pid: process.pid }));
process.exitCode = out.exitCode;
