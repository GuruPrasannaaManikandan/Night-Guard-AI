/**
 * Composition root of the CLI (doc 04 §11): builds every owner's real services for one run and hands them to
 * `runSession` / `resumeSession`. Nothing here decides anything about a task.
 */
import { join, resolve } from 'node:path';
import type { NightGuardConfig } from '../contracts/config.js';
import type { Result, RunId } from '../contracts/common.js';
import type { WorkflowKind } from '../contracts/orchestration.js';
import type { PrSnapshot, PrSummary } from '../contracts/report.js';
import type { BranchInfo, RepositoryContext } from '../contracts/repository.js';
import type { Task } from '../contracts/tasks.js';
import type { VerificationResult } from '../contracts/verification.js';
import { fail, makeError, ok } from '../core/errors.js';
import { TaskStateMachine } from '../core/tasks/TaskStateMachine.js';
import { monitorDependencies } from '../dependencies/index.js';
import { OctokitGitHubAdapter, parseGitHubRemote } from '../integrations/github/index.js';
import type { GitHubAdapter } from '../integrations/github/index.js';
import { HttpSonarClient, sonarAnalysisPort } from '../integrations/sonarqube/index.js';
import { EventLogSink, Redactor, createRunLogger } from '../logging/index.js';
import type { Logger } from '../logging/index.js';
import { DefaultEventBus, resolveLimits } from '../orchestration/index.js';
import type { ResumeSessionInput, SideWorkflow } from '../orchestration/index.js';
import { FileStateStore } from '../persistence/FileStateStore.js';
import { FileIdempotencyLedger } from '../persistence/IdempotencyLedger.js';
import { FileTaskRegistry } from '../persistence/TaskRegistry.js';
import { Diagnoser, FailureAnalyzer, PrMonitor, buildPrSummary } from '../pr-monitoring/index.js';
import { DefaultRecoveryService } from '../recovery/RecoveryService.js';
import { DefaultRetryPolicy } from '../recovery/RetryPolicy.js';
import { createTechDebtServices } from '../repair/index.js';
import { REPORT_INPUTS, ReportBuilder, ReportRenderer } from '../reporting/index.js';
import {
  DefaultBranchDetector,
  DefaultRepositoryScanner,
  LocalRepositoryAdapter,
  defaultGit,
  detectPackageJsonCommands,
} from '../repository/index.js';
import type { Git } from '../repository/index.js';
import { FlakyTestAnalyzer } from '../testing-analysis/FlakyTestAnalyzer.js';
import { DefaultAcceptancePolicy } from '../verification/AcceptancePolicy.js';
import { BuildVerifier } from '../verification/BuildVerifier.js';
import { NodeCommandRunner } from '../verification/CommandRunner.js';
import { PrService } from '../verification/PrService.js';
import { RegressionVerifier } from '../verification/RegressionVerifier.js';
import { SonarAnalysis } from '../verification/SonarAnalysis.js';
import { TestVerifier } from '../verification/TestVerifier.js';
import { VerificationPipeline } from '../verification/VerificationPipeline.js';
import { verificationArtifactPath } from '../verification/artifacts.js';
import { WorkspaceManager } from '../workspace/WorkspaceManager.js';
import type { CliDeps } from './deps.js';

type Env = Record<string, string | undefined>;
const C = 'cli/compose';

/** Provider keys Tirion may use; GITHUB_TOKEN, SONAR_TOKEN and OMEGA_STORE_KEY never reach it. */
const TIRION_KEYS = [
  'TIRION_CREDENTIALS_JSON',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
];
/** A push or a checkout of a large repository may take minutes. */
const GIT_TIMEOUT_SEC = 600;

export interface Target {
  repository: RepositoryContext;
  branches: BranchInfo;
  /** Set when this run needs GitHub; `repository.github` is set too then. */
  github?: GitHubAdapter;
}

export const selectedWorkflows = (config: NightGuardConfig): WorkflowKind[] =>
  (['tech_debt', 'pr_monitoring', 'flaky_tests', 'dependencies'] as const).filter((k) => config.workflows[k]);

/** Connects to the target repository. Read-only. An unknown default branch is an error: repairs start there. */
export async function openTarget(
  o: { config: NightGuardConfig; cwd: string; env: Env; needGitHub: boolean },
  deps: CliDeps,
): Promise<Result<Target>> {
  const git = deps.git ?? defaultGit;
  const connected = await new LocalRepositoryAdapter(git).connect(resolve(o.cwd, o.config.repository.path));
  if (!connected.ok) return connected;
  let repository = connected.value;
  let github: GitHubAdapter | undefined;
  if (o.needGitHub) {
    const token = o.env.GITHUB_TOKEN;
    github = deps.githubAdapterFactory?.(token) ?? newGitHub(o.env);
    const meta = await github.getRepository(repository);
    if (!meta.ok) return meta;
    repository = { ...repository, github: meta.value };
  }
  const override = o.config.repository.defaultBranchOverride;
  const branches = await new DefaultBranchDetector(git).detect(repository, {
    ...(repository.github ? { github: repository.github } : {}),
    ...(override ? { defaultBranchOverride: override } : {}),
  });
  if (!branches.ok) return branches;
  return ok({ repository, branches: branches.value, ...(github ? { github } : {}) });
}

const newGitHub = (env: Env): GitHubAdapter =>
  new OctokitGitHubAdapter({
    ...(env.GITHUB_TOKEN ? { token: env.GITHUB_TOKEN } : {}),
    ...(env.GITHUB_API_URL ? { baseUrl: env.GITHUB_API_URL } : {}),
  });

/** Builds the report of a run; the main branch's quality gate is read live when SonarQube is configured. */
export function reportBuilderFor(o: {
  runsDir: string;
  config?: NightGuardConfig;
  env: Env;
  repository?: RepositoryContext;
  defaultBranch?: string;
}): ReportBuilder {
  const { config, env, repository } = o;
  const sonar =
    config?.sonar.projectKey && env.SONAR_TOKEN
      ? new HttpSonarClient({ config: config.sonar, token: env.SONAR_TOKEN, backoffMs: [2_000] })
      : undefined;
  const origin = repository?.remotes.find((r) => r.name === 'origin');
  const named = origin ? parseGitHubRemote(origin.url) : null;
  return new ReportBuilder({
    runsDir: o.runsDir,
    redactor: new Redactor({ env }),
    repositoryMeta: {
      ...(named ? { fullName: `${named.owner}/${named.repo}` } : {}),
      ...(repository ? { rootPath: repository.rootPath } : {}),
      ...(o.defaultBranch ? { defaultBranch: o.defaultBranch } : {}),
    },
    ...(sonar ? { getQualityGate: (branch: string) => sonar.getQualityGate({ branch }) } : {}),
  });
}

export interface ComposeInput {
  runId: RunId;
  config: NightGuardConfig;
  cwd: string;
  env: Env;
  runsDir: string;
  target: Target;
}

export interface ComposedRun {
  store: FileStateStore;
  bus: DefaultEventBus;
  logPath: string;
  /** Everything `runSession` and `resumeSession` have in common. */
  session: Pick<ResumeSessionInput, 'store' | 'bus' | 'locksDir' | 'runsDir' | 'prepare' | 'sideWorkflows'>;
  recovery: DefaultRecoveryService;
  /** After the session: deletes worktrees of rejected repairs if so configured, closes the log. */
  close(): Promise<void>;
}

export function composeRun(i: ComposeInput, deps: CliDeps): ComposedRun {
  const { runId, config, cwd, env, runsDir, target } = i;
  const { repository, github } = target;
  const { defaultBranch } = target.branches;
  const runDir = join(runsDir, runId);
  const redactor = new Redactor({ env });

  // The log is opened by the first event, so a run that never gets its lock leaves no directory behind.
  let logger: Logger | undefined;
  let sink: EventLogSink | undefined;
  const store = new FileStateStore({
    runsDir,
    warn: (msg) => void logger?.warn(msg),
  });
  const bus = new DefaultEventBus({ store, redactor });
  store.attachBus(bus);
  bus.subscribe((e) => {
    if (e.runId !== runId) return;
    logger ??= createRunLogger({
      runId,
      component: 'nightguard',
      level: config.logging.level,
      filePath: join(runDir, 'nightguard.jsonl'),
      redactor,
    });
    sink ??= new EventLogSink({
      runId,
      runDir,
      logger,
      redactor,
      maxLogFileMB: config.logging.maxLogFileMB,
    });
    sink.handleEvent(e);
  });

  const base = deps.git ?? defaultGit;
  const git: Pick<Git, 'run'> = {
    run: (dir, args, opts) => base.run(dir, args, { timeoutSec: GIT_TIMEOUT_SEC, ...opts }),
  };
  const ledger = new FileIdempotencyLedger(join(runDir, 'ledger.json'));
  const workspaces = new WorkspaceManager({
    targetRepo: repository.rootPath,
    worktreesDir: resolve(cwd, config.workspace.dir),
    defaultBranch,
    git,
    ledger,
    bus,
  });

  const detected = detectPackageJsonCommands(repository.rootPath);
  const build = config.verification.buildCommand ?? detected.build;
  const test = config.verification.testCommand ?? detected.test;
  const { installCommand: install, junitPath, commandTimeoutSec } = config.verification;
  const techDebt = createTechDebtServices({
    runId,
    config: { ...config, logging: { ...config.logging, runsDir } },
    sonarToken: env.SONAR_TOKEN,
    store,
    bus,
    redactor,
    detectedCommands: detected,
    analysis: () => sonarAnalysis, // F14: the second scan, which lists every issue
  });

  const runner = new NodeCommandRunner();
  const sonarAnalysis = new SonarAnalysis(runner, sonarAnalysisPort(techDebt.sonar), {
    organization: config.sonar.organization,
    projectKey: config.sonar.projectKey,
    hostUrl: config.sonar.baseUrl,
    qualityGateTimeoutSec: config.verification.qualityGateTimeoutSec,
    sonarToken: env.SONAR_TOKEN ?? '',
  });
  const builds = new BuildVerifier(runner);
  const tests = new TestVerifier(runner, junitPath);
  const verification = new VerificationPipeline({
    store,
    bus,
    runsDir,
    workspace: workspaces,
    branchAtStart: async () => target.branches,
    build: builds,
    tests,
    regression: new RegressionVerifier((id) => join(runsDir, id, 'verification', 'baseline.json')),
    analysis: sonarAnalysis,
    checkIssueResolved: techDebt.repair.checkIssueResolved.bind(techDebt.repair),
    policy: new DefaultAcceptancePolicy(),
    commands: {
      ...(build ? { build } : {}),
      ...(test ? { test } : {}),
      ...(install !== undefined ? { install } : {}),
      timeoutSec: commandTimeoutSec,
    },
  });

  // Without `github.createPullRequests` nothing is pushed, so there is no pull request to find either.
  const findPullRequestByHead: GitHubAdapter['findPullRequestByHead'] = (branch) =>
    config.github.createPullRequests && github
      ? github.findPullRequestByHead(branch)
      : Promise.resolve(ok(null));
  const repoHtmlUrl = repository.github?.htmlUrl ?? '';
  const prs = new PrService({
    github: {
      findPullRequestByHead,
      createPullRequest: async (input) =>
        github
          ? github.createPullRequest(input)
          : fail(
              makeError('GITHUB_NO_REMOTE', 'this run is not connected to GitHub', C, 'createPullRequest'),
            ),
    },
    ledger,
    bus,
    readArtifact: store.readArtifact.bind(store),
    defaultBranch,
    repoHtmlUrl,
    draft: config.github.draftPullRequests,
    titleFor: (t) => `NightGuard: fix ${t.title}`, // matrix §6.3; the title is "<rule> in <file>"
  });
  const sm = new TaskStateMachine({ store, bus });
  const locksDir = resolve(cwd, '.nightguard', 'locks');
  const recovery = new DefaultRecoveryService({
    store,
    bus,
    transition: sm.transition.bind(sm),
    workspace: {
      exists: workspaces.exists.bind(workspaces),
      reset: workspaces.reset.bind(workspaces),
      patchMatches: async () => false, // the engine restarts the repair instead of only re-verifying it
    },
    findPullRequestByHead,
    repoHtmlUrl,
    locksDir,
  });

  const scanner = new DefaultRepositoryScanner({ eventBus: bus });
  const detector = new DefaultBranchDetector(base);
  const override = config.repository.defaultBranchOverride;
  const services = {
    ...techDebt,
    store,
    registry: new FileTaskRegistry({
      store,
      bus,
      // Unknown (GitHub does not answer) counts as open: better one repair less than a second pull request.
      isPullRequestOpen: async (t: Task) => {
        const pr = t.pullRequest ? await findPullRequestByHead(t.pullRequest.head) : null;
        return !pr?.ok || pr.value?.state === 'open';
      },
    }),
    retry: new DefaultRetryPolicy(),
    recovery,
    workspaces,
    prs,
    verification,
    verificationResults: {
      read: (id: RunId, executionId: string) =>
        store.readArtifact<VerificationResult>(id, verificationArtifactPath(executionId)),
    },
    repository: {
      connect: async () => ok(repository),
      getContext: () => repository,
    },
    scanner: {
      scan: (ctx: RepositoryContext, o: { exclude: string[]; maxFiles?: number }) =>
        scanner.scan(ctx, { ...o, runId }),
    },
    branches: {
      detect: (ctx: RepositoryContext) =>
        detector.detect(ctx, {
          ...(repository.github ? { github: repository.github } : {}),
          ...(override ? { defaultBranchOverride: override } : {}),
        }),
    },
    reportBuilder: reportBuilderFor({ runsDir, config, env, repository, defaultBranch }),
    reportRenderer: new ReportRenderer({ runsDir, model: config.omega.model, eventBus: bus }),
  };

  const exclude = [...config.repository.exclude];
  const save = async (name: string, data: unknown): Promise<Result<unknown>> =>
    store.writeArtifact(runId, name, data);
  const sideWorkflows: SideWorkflow[] = [
    { kind: 'dependencies', run: () => watchDependencies() },
    { kind: 'flaky_tests', run: (signal) => findFlakyTests(signal) },
  ];
  if (github) sideWorkflows.unshift({ kind: 'pr_monitoring', run: () => monitorPullRequests(github) });

  /** F16–F19, F23. Compared with the snapshot of the latest earlier run for the same repository. */
  async function monitorPullRequests(gh: GitHubAdapter): Promise<Result<unknown>> {
    const name = repository.github?.fullName ?? repository.repositoryId;
    let previousSnapshot: PrSnapshot | null = null;
    const runs = (await store.listRuns()).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    for (const r of runs) {
      if (r.runId === runId) continue;
      const s = await store.readArtifact<PrSnapshot>(r.runId, 'pr-snapshot.json');
      if (s?.repository === name) {
        previousSnapshot = s;
        break;
      }
    }
    const polled = await new PrMonitor(gh).poll(name, {
      snapshotPath: join(runDir, 'pr-snapshot.json'),
      previousSnapshot,
      fetchChecks: true,
      eventBus: bus,
      runId,
    });
    if (!polled.ok) return polled;
    const analyzer = new FailureAnalyzer(gh, redactor);
    const diagnoser = new Diagnoser({ redactor });
    const summaries: PrSummary[] = [];
    for (const pr of polled.value.pullRequests) {
      const failures = [];
      for (const check of (pr.checks ?? []).filter((c) => c.status === 'failure'))
        failures.push(await analyzer.analyze(check, { sha: pr.headSha, prNumber: pr.number }));
      const diagnosis = failures[0] ? await diagnoser.diagnose(failures[0]) : undefined;
      summaries.push(
        buildPrSummary({ pr, failures, ...(diagnosis?.ok ? { diagnosis: diagnosis.value } : {}) }),
      );
    }
    return save(REPORT_INPUTS.prSummaries, summaries);
  }

  /** F31–F33, F38. What could be read is in the report even when the registry did not answer. */
  async function watchDependencies(): Promise<Result<unknown>> {
    const scan = await services.scanner.scan(repository, { exclude });
    const section = await monitorDependencies(scan);
    const saved = await save(REPORT_INPUTS.dependencies, section);
    const [failed] = section.failed;
    return failed ? fail(failed.error) : saved;
  }

  /** F24–F26, in a clean checkout of the default branch. */
  async function findFlakyTests(signal: AbortSignal): Promise<Result<unknown>> {
    const why = (msg: string) => fail(makeError('CONFIG_INVALID', msg, C, 'findFlakyTests', { runId }));
    if (!test) return why('flaky_tests needs a test command (verification.testCommand)');
    return workspaces.withCleanCheckout(target.branches.defaultBranchSha, async (dir) => {
      const ctx = {
        cwd: dir,
        revision: target.branches.defaultBranchSha,
        logDir: join(runDir, 'flaky-tests'),
        executionId: `flaky-${runId}`,
        timeoutSec: commandTimeoutSec,
      };
      const notInstalled = await builds.install(install, ctx, signal);
      if (notInstalled) return why(notInstalled.reason ?? 'the dependencies could not be installed');
      const analyzer = new FlakyTestAnalyzer(config.flaky);
      const first = await tests.run(test, ctx, 'run-0', signal);
      const failing = analyzer.detect(first);
      if (!failing.length && first.command?.exitCode !== 0) {
        return why(
          'the tests fail, but there are no results per test: set verification.junitPath to the JUnit report',
        );
      }
      const reruns = failing.length
        ? await analyzer.rerun((id) => tests.run(test, ctx, id, signal), ctx, config.flaky.maxReruns)
        : [];
      return save(REPORT_INPUTS.flakyTests, analyzer.analyse(failing, [first, ...reruns]));
    });
  }

  return {
    store,
    bus,
    recovery,
    logPath: join(runDir, 'night-shift.log'),
    session: {
      store,
      bus,
      locksDir,
      runsDir,
      sideWorkflows,
      prepare: {
        services,
        omega: {
          model: config.omega.model,
          storeDir: resolve(cwd, config.omega.storeDir),
          maxRunDurationMs: config.omega.maxRunDurationMs,
        },
        limits: resolveLimits(config),
        tirionSecretEnv: TIRION_KEYS.filter((k) => env[k]),
        discoverInputs: { repositoryPath: repository.rootPath, exclude },
        createPullRequests: config.github.createPullRequests,
      },
    },
    async close() {
      if (!config.workspace.keepRejected) {
        const state = await store.load(runId);
        for (const t of state.ok ? Object.values(state.value.tasks) : [])
          if (t.workspace && (t.state === 'failed' || t.state === 'skipped'))
            await workspaces.remove(t.workspace).catch(() => undefined);
      }
      await logger?.flush();
    },
  };
}
