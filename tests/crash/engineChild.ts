/**
 * TEST-ONLY process for the engine crash tests (doc 03 §10, "Recovery classification for kills in
 * assigned/running/verifying/PR-created"). Real: WorkflowEngine + runSession, Omega runtime (scripted model),
 * FileStateStore, EventBus, TaskStateMachine, FileTaskRegistry, RetryPolicy, WorkspaceManager on a real git
 * repository with a real push, VerificationPipeline, AcceptancePolicy, PrService, RecoveryService.
 * Stand-ins: Sonar, Tirion (a node script that edits the file), GitHub (prs.json, survives the crash).
 *
 * argv: <root> run <killPoint> | <root> resume.  In `run` the process SIGKILLs itself at <killPoint> of the
 * SECOND task, right after the state or side effect is on disk: no handler, no flush, no cleanup.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import type { RunId } from '../../src/contracts/common.js';
import type { EventInput } from '../../src/contracts/events.js';
import type { RecoveryRecord } from '../../src/contracts/persistence.js';
import type { PullRequestRecord, VerificationResult } from '../../src/contracts/verification.js';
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
import type { GitHubPort } from '../../src/verification/PrService.js';
import { RegressionVerifier } from '../../src/verification/RegressionVerifier.js';
import { TestVerifier } from '../../src/verification/TestVerifier.js';
import { VerificationPipeline } from '../../src/verification/VerificationPipeline.js';
import { WorkspaceManager } from '../../src/workspace/WorkspaceManager.js';
import { MemoryStateStore } from '../fakes/MemoryStateStore.js';
import { REDACTOR, RUN_ID, session as fixtureSession } from '../fakes/fixtures.js';
import { nightguardModel } from '../fakes/omegaModels.js';
import { fakeServices, issue } from '../fakes/services.js';
import { testGit } from '../helpers/deeraj.js';

const [root, mode, killPoint] = process.argv.slice(2) as [string, 'run' | 'resume', string | undefined];
const repo = join(root, 'repo');
const runsDir = join(root, 'runs');
const locksDir = join(root, 'locks');
const baseSha = readFileSync(join(root, 'base-sha'), 'utf8').trim();

const die = (): Promise<never> => {
  process.kill(process.pid, 'SIGKILL');
  return new Promise<never>(() => undefined);
};

const store = new FileStateStore({ runsDir });
const bus = new DefaultEventBus({ store, redactor: REDACTOR });
store.attachBus(bus);
if (mode === 'run') {
  const emit = bus.emit.bind(bus);
  let seen = 0;
  bus.emit = async (e: EventInput) => {
    const stored = await emit(e);
    if (e.type === 'task.state_changed' && e.data.to === killPoint && ++seen === 2) await die();
    return stored;
  };
}

// ---- GitHub stand-in: file-backed, so it survives the crash as the real one would
type PR = PullRequestRecord & { body: string };
const prsFile = join(root, 'prs.json');
const prs = (): PR[] => (existsSync(prsFile) ? (JSON.parse(readFileSync(prsFile, 'utf8')) as PR[]) : []);
const github: GitHubPort = {
  findPullRequestByHead: async (b) => ({ ok: true, value: prs().find((p) => p.head === b) ?? null }),
  createPullRequest: async (p) => {
    const all = prs();
    const at = new Date().toISOString();
    const number = all.length + 1;
    all.push({
      number,
      title: p.title,
      head: p.head,
      base: p.base,
      author: 'ng',
      state: 'open',
      draft: p.draft,
      headSha: 's',
      updatedAt: at,
      body: p.body,
    });
    writeFileSync(prsFile, JSON.stringify(all));
    if (mode === 'run' && killPoint === 'pr-created' && number === 2) await die(); // PR exists, ref not saved
    return {
      ok: true,
      value: {
        number,
        url: `https://github.com/o/r/pull/${number}`,
        head: p.head,
        base: p.base,
        draft: p.draft,
        createdAt: at,
        reused: false,
      },
    };
  },
};

const ledger = new FileIdempotencyLedger(join(root, 'ledger.json'));
const workspaces = new WorkspaceManager({
  targetRepo: repo,
  worktreesDir: join(root, 'worktrees'),
  defaultBranch: 'main',
  git: testGit,
  ledger,
});
const prService = new PrService({
  github,
  ledger,
  bus,
  readArtifact: (r, p) => store.readArtifact(r, p),
  defaultBranch: 'main',
  repoHtmlUrl: 'https://github.com/o/r',
});
const runner = new NodeCommandRunner();
const verification = new VerificationPipeline({
  store,
  bus,
  workspace: workspaces,
  branchAtStart: async () => ({
    current: 'main',
    detached: false,
    headSha: baseSha,
    defaultBranch: 'main',
    defaultBranchSha: baseSha,
    protectedBranches: ['main'],
    localBranches: ['main'],
    repairBranches: [],
    source: 'config',
  }),
  build: new BuildVerifier(runner),
  tests: new TestVerifier(runner),
  regression: new RegressionVerifier((id) => join(runsDir, id, 'verification', 'baseline.json')),
  analysis: {
    analyse: async (_cwd, branch, revision) => ({
      analysis: { status: 'success', projectKey: 'k', branch, revision, analysisId: 'A' },
      qualityGate: {
        status: 'passed',
        sonarStatus: 'OK',
        conditions: [],
        retrievedAt: new Date().toISOString(),
      },
    }),
  },
  checkIssueResolved: async (plan, _ws, a) => ({
    issueId: plan.issueId,
    taskId: plan.taskId,
    revision: a.revision,
    resolved: 'yes',
    evidence: 'stand-in',
  }),
  policy: new DefaultAcceptancePolicy(),
  commands: { build: 'node check.cjs', test: 'node check.cjs', timeoutSec: 60 },
  runsDir,
});
const sm = new TaskStateMachine({ store, bus });
const recovery = new DefaultRecoveryService({
  store,
  bus,
  transition: sm.transition.bind(sm),
  workspace: {
    exists: (w) =>
      fs.access(w.path).then(
        () => true,
        () => false,
      ),
    reset: (w) => workspaces.reset(w),
    patchMatches: async () => false,
  },
  findPullRequestByHead: github.findPullRequestByHead,
  repoHtmlUrl: 'https://github.com/o/r',
  locksDir,
});

const fakes = fakeServices(new MemoryStateStore(), {
  issues: [issue('A'), issue('B'), issue('C')],
  // "Tirion": reads the prompt (`repair sonar:A`) and edits that issue's file in its worktree
  tirionScript:
    "let p='';process.stdin.on('data',d=>p+=d).on('end',()=>{const k=p.match(/sonar:(\\w)/)[1];" +
    "require('fs').appendFileSync('src/'+k+'.ts','// fixed '+k+'\\n')})",
});
const prepare = {
  services: {
    ...fakes,
    store,
    registry: new FileTaskRegistry({ store, bus }),
    retry: new DefaultRetryPolicy(),
    recovery,
    workspaces,
    prs: prService,
    verification,
    // C21 (b): the engine publishes a task accepted before the crash; RecoveryDeps.publishAccepted stays unwired
    verificationResults: {
      read: (r: RunId, executionId: string) =>
        store.readArtifact<VerificationResult>(r, verificationArtifactPath(executionId)),
    },
  },
  omega: {
    model: 'scripted',
    storeDir: join(root, 'omega'),
    maxRunDurationMs: 60_000,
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
  discoverInputs: { repositoryPath: repo, exclude: [] },
};

if (mode === 'run') {
  const out = await runSession({
    session: {
      repositoryId: 'abcdef123456',
      baseSha,
      options: fixtureSession().options,
      configHash: 'h',
      runId: RUN_ID,
    },
    store,
    bus,
    locksDir,
    runsDir,
    heartbeatIntervalMs: 200,
    prepare,
  });
  process.stderr.write(`run was not killed: ${JSON.stringify(out)}\n`);
  process.exitCode = 9;
} else {
  let plan: RecoveryRecord | undefined;
  const out = await resumeSession({
    runId: RUN_ID,
    repositoryId: 'abcdef123456',
    store,
    bus,
    locksDir,
    runsDir,
    heartbeatIntervalMs: 200,
    prepare,
    onPlanned: (r) => (plan = r),
  });
  writeFileSync(join(root, 'resume.json'), JSON.stringify({ out, plan }));
  process.exitCode = out.exitCode;
}
