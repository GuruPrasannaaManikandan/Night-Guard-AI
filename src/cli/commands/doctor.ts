/**
 * `nightguard doctor` (F95): live checks of everything an unattended run depends on, through the same clients
 * the run uses. A credential that is present but rejected is a failure.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { NightGuardError } from '../../contracts/common.js';
import type { NightGuardConfig } from '../../contracts/config.js';
import { newRunId } from '../../contracts/ids.js';
import type { RepositoryContext } from '../../contracts/repository.js';
import { toNightGuardError } from '../../core/errors.js';
import { OctokitGitHubAdapter } from '../../integrations/github/index.js';
import { HttpSonarClient } from '../../integrations/sonarqube/index.js';
import { CliTirionAdapter } from '../../integrations/tirion/index.js';
import { Redactor } from '../../logging/index.js';
import { OmegaRuntimeFactory } from '../../orchestration/index.js';
import { FULL_PATTERN, FULL_PREFIX } from '../../repair/fullScan.js';
import { DefaultBranchDetector, LocalRepositoryAdapter, defaultGit } from '../../repository/index.js';
import type { CliDeps, DoctorCheckResult, DoctorCheckStatus, DoctorReport } from '../deps.js';
import { EXIT_CONFIG_OR_PREREQ, EXIT_OK, EXIT_USAGE, type ExitCode } from '../exitCodes.js';
import { commandEnv, loadConfig, type GlobalOptions } from '../shared.js';

export type { DoctorCheckResult, DoctorCheckStatus, DoctorReport };

export interface DoctorCommandOptions extends GlobalOptions {
  only?: string;
}

export const ALL_DOCTOR_CHECK_IDS = [
  'node',
  'git',
  'config',
  'repo',
  'github.auth',
  'github.push',
  'sonar.auth',
  'sonar.project',
  'sonar.branches',
  'sonar.scanner',
  'omega.package',
  'omega.model',
  'tirion.binary',
  'tirion.auth',
] as const;
type CheckId = (typeof ALL_DOCTOR_CHECK_IDS)[number];
type Verdict = [DoctorCheckStatus, string];

const MIN_NODE = [22, 18, 0];
const MIN_GIT = [2, 30, 0];
function atLeast(version: string, min: readonly number[]): boolean {
  const have = version.replace(/^v/, '').split(/[.-]/).map(Number);
  for (let i = 0; i < min.length; i++) {
    const diff = (have[i] || 0) - (min[i] as number);
    if (diff !== 0) return diff > 0;
  }
  return true;
}
const because = (e: NightGuardError): Verdict => ['fail', `[${e.code}] ${e.message}`];

export async function runDoctorChecks(
  o: {
    only?: string[];
    cwd: string;
    env: Record<string, string | undefined>;
    configPath?: string;
    /** Loaded already, with the command line's overrides. */
    config?: NightGuardConfig;
  },
  deps: CliDeps = {},
): Promise<DoctorCheckResult[]> {
  if (deps.doctorRunner) return deps.doctorRunner(o);
  const { cwd, env } = o;
  const only = new Set<string>(o.only ?? ALL_DOCTOR_CHECK_IDS);
  const git = deps.git ?? defaultGit;
  const loaded = o.config
    ? ({ ok: true, value: o.config } as const)
    : loadConfig(commandEnv({ ...deps, cwd, env }), o.configPath ? { configPath: o.configPath } : {});
  const config = loaded.ok ? loaded.value : undefined;
  const techDebt = config?.workflows.tech_debt ?? true;
  const publishes = techDebt && (config?.github.createPullRequests ?? true);
  const usesGitHub = publishes || Boolean(config?.workflows.pr_monitoring);

  const results: DoctorCheckResult[] = [];
  const redactor = new Redactor({ env });
  /** A check that cannot be made is a failure when the run needs it, else `not_configured`. */
  const check = async (id: CheckId, required: boolean, run: () => Verdict | Promise<Verdict>) => {
    if (!only.has(id)) return;
    let verdict: Verdict;
    try {
      verdict = await run();
    } catch (e) {
      verdict = because(toNightGuardError(e, 'CONFIG_INVALID', 'cli/doctor', id));
    }
    const [status, detail] = verdict;
    results.push({ id, status, detail: redactor.redact(detail), required });
  };
  const missing = (required: boolean, what: string): Verdict => [
    required ? 'fail' : 'not_configured',
    `${what} is not set`,
  ];
  const noConfig: Verdict = ['fail', 'not checked: the configuration could not be loaded'];

  await check('node', true, () => {
    const v = process.versions.node;
    return atLeast(v, MIN_NODE)
      ? ['pass', `Node.js ${v}`]
      : ['fail', `Node.js ${v} is too old, ${MIN_NODE.join('.')} or later is needed`];
  });
  await check('git', true, async () => {
    const v = await git.version();
    if (!v) return ['fail', 'git was not found on PATH'];
    return atLeast(v, MIN_GIT)
      ? ['pass', `git ${v}`]
      : ['fail', `git ${v} is too old, 2.30 or later is needed`];
  });
  await check('config', true, () => {
    if (!loaded.ok) return because(loaded.error);
    if (techDebt && loaded.value.sonar.analysisMode === 'pull_request')
      return [
        'fail',
        'sonar.analysisMode "pull_request" is not implemented yet (doc 03 §2.3); only "branch" works',
      ];
    return ['pass', 'configuration valid'];
  });

  let repository: RepositoryContext | undefined;
  if (config) {
    const connected = await new LocalRepositoryAdapter(git).connect(resolve(cwd, config.repository.path));
    if (connected.ok) repository = connected.value;
    await check('repo', true, async () => {
      if (!connected.ok) return because(connected.error);
      const override = config.repository.defaultBranchOverride;
      const branches = await new DefaultBranchDetector(git).detect(
        connected.value,
        override ? { defaultBranchOverride: override } : {},
      );
      if (branches.ok)
        return ['pass', `${connected.value.rootPath} (default branch ${branches.value.defaultBranch})`];
      return usesGitHub
        ? ['warn', `${connected.value.rootPath}; the default branch will be read from GitHub`]
        : because(branches.error);
    });
  } else await check('repo', true, () => noConfig);

  if (only.has('github.auth') || only.has('github.push')) {
    const token = env.GITHUB_TOKEN;
    const github =
      deps.githubAdapterFactory?.(token) ??
      new OctokitGitHubAdapter({
        ...(token ? { token } : {}),
        ...(env.GITHUB_API_URL ? { baseUrl: env.GITHUB_API_URL } : {}),
      });
    const meta = token && repository ? await github.getRepository(repository) : undefined;
    const reachable = (required: boolean): Verdict | undefined => {
      if (!token) return missing(required, 'GITHUB_TOKEN');
      if (!repository || !meta) return ['fail', 'not checked: no repository is connected'];
      return meta.ok ? undefined : because(meta.error);
    };
    await check(
      'github.auth',
      usesGitHub,
      () => reachable(usesGitHub) ?? ['pass', meta?.ok ? `GitHub answers for ${meta.value.fullName}` : ''],
    );
    await check('github.push', publishes, async () => {
      const problem = reachable(publishes);
      if (problem) return problem;
      const allowed = await github.checkPushPermission();
      if (!allowed.ok) return because(allowed.error);
      if (!allowed.value.push) return ['fail', 'GITHUB_TOKEN may not push to this repository'];
      // The token opens the pull request, but git pushes with its own credentials, and nobody is there at
      // night to type them. A dry run signs in and changes nothing.
      const push = await git.run(
        (repository as RepositoryContext).rootPath,
        ['push', '--dry-run', 'origin', 'HEAD:refs/heads/nightguard/doctor'],
        { timeoutSec: 30 },
      );
      return push.exitCode === 0
        ? ['pass', 'the token and git can both push']
        : [
            'fail',
            `the token may push, but "git push" cannot: ${push.stderr.trim().split('\n').at(-1) ?? ''}`,
          ];
    });
  }

  const sonar = () =>
    deps.sonarClient ??
    new HttpSonarClient({
      config: (config as NightGuardConfig).sonar,
      token: env.SONAR_TOKEN,
      backoffMs: [1_000],
      timeoutMs: 15_000,
    });
  const noSonar = (): Verdict | undefined =>
    !config ? noConfig : !env.SONAR_TOKEN && !deps.sonarClient ? missing(techDebt, 'SONAR_TOKEN') : undefined;
  await check('sonar.auth', techDebt, async () => {
    const problem = noSonar();
    if (problem) return problem;
    const r = await sonar().validateAuth();
    return r.ok ? ['pass', 'the SonarQube token is valid'] : because(r.error);
  });
  await check('sonar.project', techDebt, async () => {
    const problem = noSonar();
    if (problem) return problem;
    if (!config?.sonar.projectKey || !config.sonar.organization)
      return missing(techDebt, 'sonar.organization / sonar.projectKey');
    const r = await sonar().getProject();
    return r.ok ? ['pass', `project ${r.value.key} (${r.value.name})`] : because(r.error);
  });
  await check('sonar.branches', techDebt, async () => {
    const problem = noSonar();
    if (problem) return problem;
    const key = 'sonar.branch.longLivedBranches.regex';
    const r = await sonar().getSettings([key, 'sonar.autoscan.enabled']);
    const pattern = r.ok ? r.value[key] : undefined;
    if (!r.ok || pattern === undefined)
      return ['warn', `not readable; the project's long-lived branches pattern must be ${FULL_PATTERN}`];
    if (r.value['sonar.autoscan.enabled'] === 'true')
      return ['fail', 'Automatic Analysis is on, so SonarQube refuses other scans: turn it off'];
    return new RegExp(`^(?:${pattern})$`).test(`${FULL_PREFIX}run/task`)
      ? ['pass', 'the long-lived branches pattern lets NightGuard check repaired issues']
      : ['fail', `no repair would be accepted: set the long-lived branches pattern to ${FULL_PATTERN}`];
  });
  // The scanner, Omega and Tirion take seconds each to start and do not depend on each other.
  const scanner = check('sonar.scanner', techDebt, async () => {
    const { NodeCommandRunner } = await import('../../verification/CommandRunner.js');
    const dir = await mkdtemp(join(tmpdir(), 'ng-doctor-'));
    try {
      const run = { id: 'npx', argv: ['npx', '--version'], cwd: dir, timeoutSec: 30, logDir: dir };
      const r = await new NodeCommandRunner().run(run);
      return r.exitCode === 0
        ? ['pass', 'npx starts; it downloads @sonar/scan when it is first used']
        : ['fail', 'npx could not be started; the SonarQube scanner runs through it'];
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await check('omega.package', techDebt, () => {
    import.meta.resolve('@future-agi/omega-core'); // throws when it is not installed
    return ['pass', '@future-agi/omega-core is installed'];
  });
  const omega = check('omega.model', techDebt, async () => {
    if (deps.omegaProbe) {
      const r = await deps.omegaProbe.probe();
      return r.ok ? ['pass', r.value] : because(r.error);
    }
    if (!config) return noConfig;
    // Loading Omega takes seconds, which is a long wait for being told that the key is missing.
    if (config.omega.model.startsWith('openai:') && !env.OPENAI_API_KEY)
      return missing(techDebt, 'OPENAI_API_KEY');
    const storeDir = await mkdtemp(join(tmpdir(), 'ng-doctor-'));
    try {
      const { model } = config.omega;
      const probe = { model, storeDir, maxRunDurationMs: 60_000 };
      const tools = { scout: [], planner: [], verifier: [], reporter: [] };
      const r = await OmegaRuntimeFactory.probe(probe, tools, newRunId());
      return r.ok ? ['pass', `${model} answered`] : because(r.error);
    } finally {
      await rm(storeDir, { recursive: true, force: true });
    }
  });

  const tirionChecks = async (): Promise<void> => {
    if (!only.has('tirion.binary') && !only.has('tirion.auth')) return;
    const binary = config?.tirion.binary ?? 'tirion';
    const tirion = deps.tirionPreflight ?? new CliTirionAdapter({ binary, runsDir: tmpdir(), redactor });
    const pre = await tirion.preflight();
    await check('tirion.binary', techDebt, () =>
      pre.ok ? ['pass', `${binary} ${pre.value.version}`] : because(pre.error),
    );
    await check('tirion.auth', techDebt, () => {
      if (!pre.ok) return ['fail', 'not checked: Tirion does not start'];
      if (pre.value.authConfigured) return ['pass', 'Tirion has a model provider'];
      return env.TIRION_CREDENTIALS_JSON
        ? ['pass', 'TIRION_CREDENTIALS_JSON is set']
        : ['fail', 'Tirion has no model provider: run "tirion auth login" or set TIRION_CREDENTIALS_JSON'];
    });
  };
  await Promise.all([scanner, omega, tirionChecks()]);
  const order = (r: DoctorCheckResult): number => ALL_DOCTOR_CHECK_IDS.indexOf(r.id as CheckId);
  return results.sort((a, b) => order(a) - order(b));
}

export async function runDoctorCommand(o: DoctorCommandOptions, deps: CliDeps = {}): Promise<ExitCode> {
  const { cwd, env, io } = commandEnv(deps);
  const only = o.only
    ?.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const unknown = only?.filter((id) => !(ALL_DOCTOR_CHECK_IDS as readonly string[]).includes(id)) ?? [];
  if (unknown.length) {
    io.stderr(`Unknown check: ${unknown.join(', ')}. Valid checks: ${ALL_DOCTOR_CHECK_IDS.join(', ')}`);
    return EXIT_USAGE;
  }
  const checks = await runDoctorChecks(
    { ...(only ? { only } : {}), cwd, env, ...(o.configPath ? { configPath: o.configPath } : {}) },
    deps,
  );
  const report: DoctorReport = {
    ok: !checks.some((c) => c.required && c.status === 'fail'),
    checkedAt: new Date().toISOString(),
    checks,
  };
  if (o.json) io.stdout(JSON.stringify(report, null, 2));
  else {
    const width = Math.max(...checks.map((c) => c.id.length)) + 2;
    for (const c of checks) io.stdout(`${c.id.padEnd(width)}${c.status.toUpperCase().padEnd(16)}${c.detail}`);
    io.stdout('');
    io.stdout(report.ok ? 'Ready: every required check passed.' : 'Not ready: fix the checks marked FAIL.');
  }
  return report.ok ? EXIT_OK : EXIT_CONFIG_OR_PREREQ;
}
