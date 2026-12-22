/**
 * PR #2 orchestration + Deeraj's REAL modules (feat/deeraj-on-orchestration): FileStateStore, TaskRegistry,
 * RetryPolicy, RecoveryService, VerificationPipeline, CommandRunner, AcceptancePolicy, WorkspaceManager,
 * IdempotencyLedger, PrService. Real git worktrees, real build/test commands, real push to a local bare
 * remote. Nothing here chooses an execution id or writes a verification artifact.
 *
 * Still stand-ins (their owners have no merged module): SonarQube analysis, the issue check, planner and
 * Tirion (Chetan), the GitHub HTTP API and scanner (Agneay). The Omega model is scripted.
 *
 * A crash is a real child process (crashChild.ts) that exits at a chosen moment; the test then resumes the
 * run from the files, worktrees and stale lock it left behind.
 * NG_CACHED_LOAD=1 serves FileStateStore.load() from its cache, to separate engine results from the known
 * load()/write race on Windows (Deeraj's module). Without it the store runs as it is.
 */
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Task } from '../../src/contracts/tasks.js';
import { TaskStateMachine } from '../../src/core/tasks/TaskStateMachine.js';
import { DefaultEventBus } from '../../src/orchestration/EventBus.js';
import { resumeSession, runSession } from '../../src/orchestration/runSession.js';
import { FileStateStore } from '../../src/persistence/FileStateStore.js';
import { FileIdempotencyLedger } from '../../src/persistence/IdempotencyLedger.js';
import { FileTaskRegistry } from '../../src/persistence/TaskRegistry.js';
import { DefaultRecoveryService } from '../../src/recovery/RecoveryService.js';
import { DefaultRetryPolicy } from '../../src/recovery/RetryPolicy.js';
import { resolveLimits } from '../../src/runtime/limits.js';
import { DefaultAcceptancePolicy } from '../../src/verification/AcceptancePolicy.js';
import { verificationArtifactPath } from '../../src/verification/artifacts.js';
import { BuildVerifier } from '../../src/verification/BuildVerifier.js';
import { NodeCommandRunner } from '../../src/verification/CommandRunner.js';
import { PrService } from '../../src/verification/PrService.js';
import { RegressionVerifier } from '../../src/verification/RegressionVerifier.js';
import { TestVerifier } from '../../src/verification/TestVerifier.js';
import { VerificationPipeline } from '../../src/verification/VerificationPipeline.js';
import { WorkspaceManager } from '../../src/workspace/WorkspaceManager.js';
import { REDACTOR, RUN_ID, session } from '../fakes/fixtures.js';
import { nightguardModel } from '../fakes/omegaModels.js';
import { REPO_ID, fakeServices, issue } from '../fakes/services.js';
import { testGit } from '../helpers/deeraj.js';

class CachedLoadStore extends FileStateStore {
  override async load(runId: string) {
    const hit = (this as unknown as { cache: Map<string, unknown> }).cache.get(runId);
    return hit ? { ok: true as const, value: structuredClone(hit) as never } : super.load(runId);
  }
}

const REPAIR = `let i='';process.stdin.on('data',d=>i+=d).on('end',()=>{
  require('fs').writeFileSync('src/'+i.trim().slice(-1)+'.ts','fixed\\n');process.exit(0)})`;

export interface World {
  root: string;
  repo: string;
  sha: string;
  prs: { number: number; head: string; body: string }[];
}
let w: World;
export const useWorld = (next: World): World => (w = next);

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const r = await testGit.run(cwd, args);
  if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

export async function newWorld(): Promise<World> {
  const root = mkdtempSync(join(tmpdir(), 'ng-real-'));
  const repo = join(root, 'repo');
  await git(root, 'init', '-q', '--bare', 'origin.git');
  await git(root, 'init', '-q', '-b', 'main', 'repo');
  await git(repo, 'config', 'core.autocrlf', 'false');
  mkdirSync(join(repo, 'src'));
  for (const k of ['A', 'B', 'C']) writeFileSync(join(repo, 'src', `${k}.ts`), 'smell\n');
  writeFileSync(join(repo, 'check.mjs'), "console.log(' Tests  3 passed (3)')\n");
  await git(repo, 'add', '-A');
  await git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-qm', 'base');
  await git(repo, 'remote', 'add', 'origin', join(root, 'origin.git'));
  await git(repo, 'push', '-q', 'origin', 'main');
  return useWorld({ root, repo, sha: await git(repo, 'rev-parse', 'HEAD'), prs: [] });
}

export interface Hooks {
  onDiscover?: () => void;
  onRepair?: (issueId: string) => void;
  onVerify?: () => void;
  onCommit?: () => void;
  dependsOn?: Record<string, string>;
  maxAttempts?: number;
}

/** One process: new instances of everything, over the files in `<root>/ng`. */
export function proc(keys: string[], hooks: Hooks = {}) {
  const base = join(w.root, 'ng');
  const runsDir = join(base, 'runs');
  const store = new (process.env.NG_CACHED_LOAD ? CachedLoadStore : FileStateStore)({ runsDir });
  const bus = new DefaultEventBus({ store, redactor: REDACTOR });
  store.attachBus(bus);
  const sm = new TaskStateMachine({ store, bus });
  const ledger = new FileIdempotencyLedger(join(base, 'ops.json'));
  const workspaces = new WorkspaceManager({
    targetRepo: w.repo,
    worktreesDir: join(w.root, 'worktrees'),
    defaultBranch: 'main',
    git: testGit,
    ledger,
  });
  const commit = workspaces.commit.bind(workspaces);
  workspaces.commit = async (ws, t, msg) => {
    hooks.onCommit?.();
    return commit(ws, t, msg);
  };
  const branch = {
    current: 'main',
    detached: false,
    headSha: w.sha,
    defaultBranch: 'main',
    defaultBranchSha: w.sha,
    protectedBranches: ['main'],
    localBranches: ['main'],
    repairBranches: [],
    source: 'config' as const,
  };
  const github = {
    findPullRequestByHead: async (head: string) => {
      const p = w.prs.find((x) => x.head === head);
      return {
        ok: true as const,
        value: (p ? { ...p, base: 'main', updatedAt: new Date().toISOString() } : null) as never,
      };
    },
    createPullRequest: async (i: { head: string; base: string; body: string; draft: boolean }) => {
      const p = { number: w.prs.length + 1, head: i.head, body: i.body };
      w.prs.push(p);
      return {
        ok: true as const,
        value: {
          ...p,
          url: '',
          base: i.base,
          draft: i.draft,
          createdAt: new Date().toISOString(),
          reused: false,
        },
      };
    },
  };
  const runner = new NodeCommandRunner();
  const repoHtmlUrl = 'https://github.com/o/r';
  const services = fakeServices(store as never, {
    issues: keys.map((k) => issue(k)),
    tirionScript: REPAIR,
  });
  const discover = services.issues.discover.bind(services.issues);
  services.issues.discover = async (o) => {
    hooks.onDiscover?.();
    return discover(o);
  };
  const plan = services.planner.plan.bind(services.planner);
  const ids: Record<string, string> = {};
  services.planner.plan = (i) => {
    const r = plan(i);
    if (r.ok) {
      const key = i.issue.issueId.slice(-1);
      ids[key] = r.value.task.taskId;
      const pre = hooks.dependsOn?.[key];
      if (pre)
        r.value.task.dependsOn.push({
          taskId: ids[pre] as string,
          reason: 'explicit',
          requiredState: 'accepted',
        });
    }
    return r;
  };
  const prepareRepair = services.repair.prepare.bind(services.repair);
  services.repair.prepare = async (p, ws, attempt) => {
    hooks.onRepair?.(p.issueId);
    return prepareRepair(p, ws, attempt);
  };
  Object.assign(services, {
    retry: new DefaultRetryPolicy([0, 0, 0]),
    registry: new FileTaskRegistry({ store, bus }),
    branches: { detect: async () => ({ ok: true, value: branch }) },
    workspaces,
    verification: new VerificationPipeline({
      store,
      bus,
      runsDir,
      workspace: workspaces,
      branchAtStart: async () => branch,
      build: new BuildVerifier(runner),
      tests: new TestVerifier(runner),
      regression: new RegressionVerifier((id) => join(runsDir, id, 'verification', 'baseline.json')),
      analysis: {
        analyse: async (_c, b, revision) => ({
          analysis: { status: 'success', projectKey: 'k', branch: b, revision, analysisId: 'a' },
          qualityGate: {
            status: 'passed',
            sonarStatus: 'OK',
            conditions: [],
            retrievedAt: new Date().toISOString(),
          },
        }),
      },
      checkIssueResolved: async (p, _ws, a) => {
        hooks.onVerify?.();
        return {
          issueId: p.issueId,
          taskId: p.taskId,
          revision: a.revision,
          resolved: 'yes',
          evidence: 'stand-in',
        };
      },
      policy: new DefaultAcceptancePolicy(),
      commands: { build: 'node --version', test: 'node check.mjs', timeoutSec: 30 },
    }),
    prs: new PrService({
      github,
      ledger,
      bus,
      readArtifact: store.readArtifact.bind(store),
      defaultBranch: 'main',
      repoHtmlUrl,
    }),
    recovery: new DefaultRecoveryService({
      store,
      bus,
      transition: sm.transition.bind(sm),
      workspace: {
        exists: workspaces.exists.bind(workspaces),
        reset: workspaces.reset.bind(workspaces),
        patchMatches: async () => false,
      },
      findPullRequestByHead: github.findPullRequestByHead,
      repoHtmlUrl,
      locksDir: join(base, 'locks'),
    }),
    verificationResults: {
      read: (runId: string, executionId: string) =>
        store.readArtifact(runId, verificationArtifactPath(executionId)),
    },
  });
  const common = {
    store,
    bus,
    locksDir: join(base, 'locks'),
    runsDir,
    heartbeatIntervalMs: 1_000,
    proc: new EventEmitter() as never,
    prepare: {
      services,
      omega: {
        model: 'scripted',
        storeDir: join(base, 'omega'),
        maxRunDurationMs: 60_000,
        providers: [nightguardModel()],
      },
      limits: resolveLimits({
        limits: {
          maxConcurrentTasks: 1,
          maxTasksPerRun: 5,
          maxAttempts: hooks.maxAttempts ?? 2,
          maxDurationMinutes: 30,
          rediscoverEveryMinutes: 60,
          stopWhenIdle: true,
        },
      }),
      tirionSecretEnv: [],
      discoverInputs: { repositoryPath: w.repo, exclude: [] },
    },
  };
  return {
    start: () =>
      runSession({
        ...common,
        session: {
          repositoryId: REPO_ID,
          baseSha: w.sha,
          options: session().options,
          configHash: 'h',
          runId: RUN_ID,
        },
      }),
    resume: () => resumeSession({ ...common, runId: RUN_ID, repositoryId: REPO_ID }),
    state: () => {
      const s = JSON.parse(readFileSync(join(runsDir, RUN_ID, 'state.json'), 'utf8')) as {
        session: { state: string };
        tasks: Record<string, Task>;
        discoveries: Record<string, { state: string }>;
      };
      const by = (k: string) => Object.values(s.tasks).find((t) => t.issueId === `sonar:${k}`) as Task;
      return { ...s, by };
    },
    runDir: join(runsDir, RUN_ID),
  };
}
