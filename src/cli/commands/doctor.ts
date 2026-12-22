import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { execa } from 'execa';
import { ConfigLoader } from '../../config/ConfigLoader.js';
import type { GitHubRepository, NightGuardConfig, RepositoryContext } from '../../contracts/index.js';
import { newRunId } from '../../contracts/ids.js';
import { OctokitGitHubAdapter } from '../../integrations/github/GitHubAdapter.js';
import { defaultRedactor } from '../../logging/Redactor.js';
import { OmegaRuntimeFactory } from '../../orchestration/OmegaRuntimeFactory.js';
import { DefaultBranchDetector } from '../../repository/BranchDetector.js';
import { defaultGit } from '../../repository/git.js';
import { LocalRepositoryAdapter } from '../../repository/RepositoryAdapter.js';
import type { AgentToolset } from '../../runtime/omega.js';
import { defaultCliIo } from '../deps.js';
import type { CliDeps, DoctorCheckResult, DoctorCheckStatus, DoctorReport } from '../deps.js';
import { EXIT_CONFIG_OR_PREREQ, EXIT_OK, EXIT_USAGE } from '../exitCodes.js';
import type { ExitCode } from '../exitCodes.js';

export type { DoctorCheckResult, DoctorCheckStatus, DoctorReport };

export interface DoctorCommandOptions {
  only?: string;
  json?: boolean;
  configPath?: string;
  runsDir?: string;
  logLevel?: 'debug' | 'info' | 'warn' | 'error';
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
  'sonar.scanner',
  'omega.package',
  'omega.model',
  'tirion.binary',
  'tirion.auth',
] as const;

const EMPTY_TOOLSET: AgentToolset = {
  scout: [],
  planner: [],
  verifier: [],
  reporter: [],
};

function parseSemver(version: string): [number, number, number] {
  const cleaned = version.replace(/^v/, '').split('-')[0] ?? '0.0.0';
  const parts = cleaned.split('.').map((p) => Number.parseInt(p, 10) || 0);
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
}

function compareSemver(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i += 1) {
    if (a[i]! !== b[i]!) return a[i]! - b[i]!;
  }
  return 0;
}

export async function runDoctorChecks(
  opts: {
    only?: string[];
    cwd: string;
    env: Record<string, string | undefined>;
    configPath?: string;
  },
  deps: CliDeps = {},
): Promise<DoctorCheckResult[]> {
  if (deps.doctorRunner) {
    return deps.doctorRunner(opts);
  }

  const selected = new Set<string>(opts.only ?? ALL_DOCTOR_CHECK_IDS);
  const want = (id: string): boolean => selected.has(id);
  const results: DoctorCheckResult[] = [];
  const git = deps.git ?? defaultGit;

  // 1. node (>= 22.18.0)
  if (want('node')) {
    const cur = parseSemver(process.versions.node);
    const min: [number, number, number] = [22, 18, 0];
    const ok = compareSemver(cur, min) >= 0;
    results.push({
      id: 'node',
      status: ok ? 'pass' : 'fail',
      detail: ok
        ? `Node.js v${process.versions.node} (>= 22.18.0)`
        : `Node.js v${process.versions.node} is below minimum required >= 22.18.0`,
      required: true,
    });
  }

  // 2. git (>= 2.30.0)
  if (want('git')) {
    const ver = await git.version();
    if (!ver) {
      results.push({
        id: 'git',
        status: 'fail',
        detail: 'git binary not found on PATH',
        required: true,
      });
    } else {
      const ok = compareSemver(parseSemver(ver), [2, 30, 0]) >= 0;
      results.push({
        id: 'git',
        status: ok ? 'pass' : 'fail',
        detail: ok ? `git ${ver} (>= 2.30)` : `git ${ver} is below minimum required 2.30`,
        required: true,
      });
    }
  }

  // 3. config
  let config: NightGuardConfig | null = null;
  const loader = new ConfigLoader();
  const cfgRes = loader.load({
    cwd: opts.cwd,
    env: opts.env,
    cli: { configPath: opts.configPath },
    allowMissingDefault: false,
  });
  if (cfgRes.ok) {
    config = cfgRes.value;
  }
  if (want('config')) {
    results.push({
      id: 'config',
      status: cfgRes.ok ? 'pass' : 'fail',
      detail: cfgRes.ok ? 'Configuration valid' : `[${cfgRes.error.code}] ${cfgRes.error.message}`,
      required: true,
    });
  }

  // 4. repo
  let repoCtx: RepositoryContext | null = null;
  if (config) {
    const adapter = new LocalRepositoryAdapter(git);
    const repoPath = resolve(opts.cwd, config.repository.path);
    const connectRes = await adapter.connect(repoPath);
    if (connectRes.ok) {
      repoCtx = connectRes.value;
    }
    if (want('repo')) {
      if (!connectRes.ok) {
        results.push({
          id: 'repo',
          status: 'fail',
          detail: `[${connectRes.error.code}] ${connectRes.error.message}`,
          required: true,
        });
      } else {
        const detector = new DefaultBranchDetector(git);
        const branchRes = await detector.detect(connectRes.value, {
          defaultBranchOverride: config.repository.defaultBranchOverride,
        });
        results.push({
          id: 'repo',
          status: branchRes.ok ? 'pass' : 'fail',
          detail: branchRes.ok
            ? `Connected ${connectRes.value.rootPath} (default branch: ${branchRes.value.defaultBranch})`
            : `[${branchRes.error.code}] Connected ${connectRes.value.rootPath}, but default branch unresolved`,
          required: true,
        });
      }
    }
  } else if (want('repo')) {
    results.push({
      id: 'repo',
      status: 'fail',
      detail: 'Skipped: configuration could not be loaded',
      required: true,
    });
  }

  // 5 & 6. github.auth & github.push
  const ghToken = opts.env['GITHUB_TOKEN'];
  const ghRequired = Boolean(config?.github.createPullRequests || config?.workflows.pr_monitoring);
  const ghAdapter = deps.githubAdapterFactory
    ? deps.githubAdapterFactory(ghToken)
    : new OctokitGitHubAdapter({ token: ghToken });
  let ghRepo: GitHubRepository | null = null;

  if (want('github.auth') || want('github.push')) {
    if (!ghToken) {
      if (want('github.auth')) {
        results.push({
          id: 'github.auth',
          status: ghRequired ? 'fail' : 'not_configured',
          detail: 'GITHUB_TOKEN environment variable is not set',
          required: ghRequired,
        });
      }
      if (want('github.push')) {
        results.push({
          id: 'github.push',
          status: ghRequired ? 'fail' : 'not_configured',
          detail: 'Skipped: GITHUB_TOKEN is not set',
          required: Boolean(config?.github.createPullRequests),
        });
      }
    } else if (!repoCtx) {
      if (want('github.auth')) {
        results.push({
          id: 'github.auth',
          status: 'fail',
          detail: 'Cannot verify GitHub repository without connected local repository',
          required: ghRequired,
        });
      }
      if (want('github.push')) {
        results.push({
          id: 'github.push',
          status: 'fail',
          detail: 'Cannot verify GitHub push permission without connected repository',
          required: Boolean(config?.github.createPullRequests),
        });
      }
    } else {
      const repoRes = await ghAdapter.getRepository(repoCtx);
      if (repoRes.ok) {
        ghRepo = repoRes.value;
      }
      if (want('github.auth')) {
        results.push({
          id: 'github.auth',
          status: repoRes.ok ? 'pass' : 'fail',
          detail: repoRes.ok
            ? `Authenticated to ${repoRes.value.fullName} (default: ${repoRes.value.defaultBranch})`
            : `[${repoRes.error.code}] ${repoRes.error.message}`,
          required: ghRequired,
        });
      }
      if (want('github.push')) {
        if (!ghRepo) {
          results.push({
            id: 'github.push',
            status: 'fail',
            detail: 'Skipped: github.auth check failed',
            required: Boolean(config?.github.createPullRequests),
          });
        } else {
          const pushRes = await ghAdapter.checkPushPermission();
          results.push({
            id: 'github.push',
            status: pushRes.ok && pushRes.value.push ? 'pass' : 'fail',
            detail: pushRes.ok
              ? pushRes.value.push
                ? `Push permission verified on ${ghRepo.fullName}`
                : `Token does not have push permission on ${ghRepo.fullName}`
              : `[${pushRes.error.code}] ${pushRes.error.message}`,
            required: Boolean(config?.github.createPullRequests),
          });
        }
      }
    }
  }

  // 7 & 8. sonar.auth & sonar.project — delegated strictly to Chetan's SonarClient (no raw fetch)
  const sonarToken = opts.env['SONAR_TOKEN'];
  const sonarRequired = Boolean(config?.workflows.tech_debt);

  if (want('sonar.auth')) {
    if (deps.sonarClient) {
      const authRes = await deps.sonarClient.validateAuth();
      results.push({
        id: 'sonar.auth',
        status: authRes.ok && authRes.value.valid ? 'pass' : 'fail',
        detail: authRes.ok
          ? authRes.value.valid
            ? 'SonarQube authentication valid'
            : 'SonarQube token rejected (valid=false)'
          : `[${authRes.error.code}] ${authRes.error.message}`,
        required: sonarRequired,
      });
    } else if (!sonarToken) {
      results.push({
        id: 'sonar.auth',
        status: sonarRequired ? 'fail' : 'not_configured',
        detail: 'SONAR_TOKEN environment variable is not set',
        required: sonarRequired,
      });
    } else {
      results.push({
        id: 'sonar.auth',
        status: sonarRequired ? 'fail' : 'not_configured',
        detail: 'SonarClient (Chetan) is not wired in CLI composition; cannot run live SonarQube auth check',
        required: sonarRequired,
      });
    }
  }

  if (want('sonar.project')) {
    const projectKey = config?.sonar.projectKey ?? '';
    if (deps.sonarClient) {
      const projRes = await deps.sonarClient.getProject();
      results.push({
        id: 'sonar.project',
        status: projRes.ok ? 'pass' : 'fail',
        detail: projRes.ok
          ? `SonarQube project "${projRes.value.key}" reachable`
          : `[${projRes.error.code}] ${projRes.error.message}`,
        required: sonarRequired,
      });
    } else if (!sonarToken || !projectKey) {
      results.push({
        id: 'sonar.project',
        status: sonarRequired ? 'fail' : 'not_configured',
        detail: !sonarToken
          ? 'SONAR_TOKEN is not set'
          : 'sonar.projectKey is not configured in nightguard.config.json',
        required: sonarRequired,
      });
    } else {
      results.push({
        id: 'sonar.project',
        status: sonarRequired ? 'fail' : 'not_configured',
        detail: 'SonarClient (Chetan) is not wired in CLI composition; cannot verify SonarQube project',
        required: sonarRequired,
      });
    }
  }

  // 9. sonar.scanner
  if (want('sonar.scanner')) {
    const req = createRequire(import.meta.url);
    let scannerFound = false;
    let detail = 'Neither @sonar/scan nor sonar-scanner binary found';
    try {
      req.resolve('@sonar/scan');
      scannerFound = true;
      detail = '@sonar/scan package installed';
    } catch {
      const scanRes = await execa('sonar-scanner', ['--version'], {
        shell: false,
        reject: false,
        timeout: 10_000,
      });
      if (scanRes.exitCode === 0) {
        scannerFound = true;
        detail = 'sonar-scanner CLI found on PATH';
      }
    }
    results.push({
      id: 'sonar.scanner',
      status: scannerFound ? 'pass' : sonarRequired ? 'warn' : 'not_configured',
      detail,
      required: false,
    });
  }

  // 10 & 11. omega.package & omega.model — uses live OmegaRuntimeFactory.probe (F95)
  if (want('omega.package') || want('omega.model')) {
    const req = createRequire(import.meta.url);
    let omegaInstalled: boolean;
    try {
      req.resolve('@future-agi/omega-core');
      omegaInstalled = true;
    } catch {
      omegaInstalled = false;
    }

    if (want('omega.package')) {
      results.push({
        id: 'omega.package',
        status: omegaInstalled ? 'pass' : 'fail',
        detail: omegaInstalled
          ? '@future-agi/omega-core resolved'
          : '@future-agi/omega-core is not installed',
        required: true,
      });
    }

    if (want('omega.model')) {
      const model = opts.env['OMEGA_MODEL'] ?? config?.omega.model ?? '';
      if (!omegaInstalled) {
        results.push({
          id: 'omega.model',
          status: 'fail',
          detail: '@future-agi/omega-core is not installed; cannot probe model',
          required: true,
        });
      } else if (!model) {
        results.push({
          id: 'omega.model',
          status: 'fail',
          detail: 'OMEGA_MODEL / omega.model is not configured',
          required: true,
        });
      } else {
        const probeFn = deps.omegaProbe ?? OmegaRuntimeFactory.probe;
        const probeRes = await probeFn(
          {
            model,
            storeDir: resolve(opts.cwd, config?.omega.storeDir ?? '.nightguard/omega'),
            maxRunDurationMs: config?.omega.maxRunDurationMs ?? 60_000,
            probeTimeoutMs: 30_000,
          },
          EMPTY_TOOLSET,
          newRunId(),
        );
        results.push({
          id: 'omega.model',
          status: probeRes.ok ? 'pass' : 'fail',
          detail: probeRes.ok
            ? `Model "${model}" live probe succeeded (${defaultRedactor.redact(probeRes.value)})`
            : `[${probeRes.error.code}] ${defaultRedactor.redact(probeRes.error.message)}`,
          required: true,
        });
      }
    }
  }

  // 12 & 13. tirion.binary & tirion.auth
  const tirionBin = config?.tirion.binary ?? 'tirion';
  if (want('tirion.binary') || want('tirion.auth')) {
    if (deps.tirionPreflight) {
      const pre = await deps.tirionPreflight.preflight();
      if (want('tirion.binary')) {
        results.push({
          id: 'tirion.binary',
          status: pre.ok ? 'pass' : 'fail',
          detail: pre.ok ? `tirion ${pre.value.version}` : `[${pre.error.code}] ${pre.error.message}`,
          required: true,
        });
      }
      if (want('tirion.auth')) {
        results.push({
          id: 'tirion.auth',
          status: pre.ok && pre.value.authConfigured ? 'pass' : 'fail',
          detail: pre.ok
            ? pre.value.authConfigured
              ? 'Tirion provider auth configured'
              : 'Tirion provider auth not configured'
            : `[${pre.error.code}] ${pre.error.message}`,
          required: true,
        });
      }
    } else {
      const verRes = await execa(tirionBin, ['--version'], {
        shell: false,
        reject: false,
        timeout: 10_000,
      });
      const binOk = verRes.exitCode === 0;
      if (want('tirion.binary')) {
        results.push({
          id: 'tirion.binary',
          status: binOk ? 'pass' : 'fail',
          detail: binOk
            ? `${tirionBin}: ${(verRes.stdout || '').trim()}`
            : `Tirion binary "${tirionBin}" not found or failed (${verRes.stderr || 'ENOENT'})`,
          required: true,
        });
      }
      if (want('tirion.auth')) {
        if (!binOk) {
          results.push({
            id: 'tirion.auth',
            status: 'fail',
            detail: 'Skipped: Tirion binary not available',
            required: true,
          });
        } else {
          const authRes = await execa(tirionBin, ['auth', 'status', '--json'], {
            shell: false,
            reject: false,
            timeout: 10_000,
          });
          const authOk =
            authRes.exitCode === 0 &&
            !/no provider is configured/i.test(`${authRes.stdout}\n${authRes.stderr}`);
          results.push({
            id: 'tirion.auth',
            status: authOk ? 'pass' : 'fail',
            detail: authOk
              ? 'Tirion auth status healthy'
              : `Tirion auth check failed: ${defaultRedactor.redact((authRes.stderr || authRes.stdout || 'no provider configured').trim())}`,
            required: true,
          });
        }
      }
    }
  }

  return results;
}

export async function runDoctorCommand(options: DoctorCommandOptions, deps: CliDeps = {}): Promise<ExitCode> {
  const cwd = deps.cwd ?? process.cwd();
  const env = deps.env ?? process.env;
  const io = deps.io ?? defaultCliIo;

  let only: string[] | undefined;
  if (options.only) {
    only = options.only
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    const unknown = only.filter((id) => !(ALL_DOCTOR_CHECK_IDS as readonly string[]).includes(id));
    if (unknown.length > 0) {
      io.stderr(
        `Unknown doctor check id(s): ${unknown.join(', ')}. Valid checks: ${ALL_DOCTOR_CHECK_IDS.join(', ')}`,
      );
      return EXIT_USAGE;
    }
  }

  const checks = await runDoctorChecks(
    {
      only,
      cwd,
      env,
      configPath: options.configPath,
    },
    deps,
  );

  const hasRequiredFailure = checks.some((c) => c.required && c.status === 'fail');
  const report: DoctorReport = {
    ok: !hasRequiredFailure,
    checkedAt: new Date().toISOString(),
    checks,
  };

  if (options.json) {
    io.stdout(JSON.stringify(report, null, 2));
  } else {
    io.stdout('NightGuard Doctor Checks:');
    io.stdout('');
    const maxIdLen = Math.max(...checks.map((c) => c.id.length), 14);
    for (const check of checks) {
      const padId = check.id.padEnd(maxIdLen + 2);
      const statusTag = check.status.toUpperCase().padEnd(14);
      io.stdout(`  ${padId} ${statusTag} ${check.detail}`);
    }
    io.stdout('');
    io.stdout(report.ok ? 'Doctor summary: PASS' : 'Doctor summary: FAIL (required prerequisites missing)');
  }

  return report.ok ? EXIT_OK : EXIT_CONFIG_OR_PREREQ;
}
