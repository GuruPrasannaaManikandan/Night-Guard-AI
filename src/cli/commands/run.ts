/**
 * `nightguard run` (F90, F72–F75): checks the prerequisites, then `runSession` owns the run: lock, state,
 * signals, heartbeat, schedule, engine, report and exit code. "started" is printed only once it really is.
 */
import { join } from 'node:path';
import type { RunId } from '../../contracts/common.js';
import type { NightGuardConfig } from '../../contracts/config.js';
import { newRunId } from '../../contracts/ids.js';
import type { RunOptions, WorkflowKind } from '../../contracts/orchestration.js';
import { computeConfigHash } from '../../config/index.js';
import { CRON_NOT_IMPLEMENTED, parseStartAt, runSession, spawnDetached } from '../../orchestration/index.js';
import { FileStateStore } from '../../persistence/FileStateStore.js';
import { composeRun, openTarget, selectedWorkflows } from '../compose.js';
import type { CliDeps } from '../deps.js';
import { EXIT_CONFIG_OR_PREREQ, EXIT_FAILED, EXIT_OK, EXIT_USAGE, type ExitCode } from '../exitCodes.js';
import {
  commandEnv,
  loadConfig,
  reportFailure,
  reportOutcome,
  runsDirOf,
  type GlobalOptions,
} from '../shared.js';
import { ALL_DOCTOR_CHECK_IDS, runDoctorChecks } from './doctor.js';

export interface RunCommandOptions extends GlobalOptions {
  unattended?: boolean;
  detach?: boolean;
  maxTasks?: number;
  maxDuration?: number;
  workflows?: string;
  dryRun?: boolean;
  startAt?: string;
  cron?: string;
  /** Set by the parent of a detached run (runtime/Detach). */
  internalChild?: boolean;
  runId?: RunId;
}

const WORKFLOWS: readonly WorkflowKind[] = ['tech_debt', 'pr_monitoring', 'flaky_tests', 'dependencies'];

/** The doctor checks a run depends on. */
export function prerequisites(workflows: readonly WorkflowKind[], dryRun: boolean): string[] {
  const local = ['node', 'git', 'config', 'repo'];
  if (!workflows.includes('tech_debt'))
    return workflows.includes('pr_monitoring') ? [...local, 'github.auth'] : local;
  if (!dryRun) return [...ALL_DOCTOR_CHECK_IDS];
  // Planning reads SonarQube and uses Omega; nothing is repaired, scanned or pushed.
  const plan = [...local, 'sonar.auth', 'sonar.project', 'omega.package', 'omega.model'];
  return workflows.includes('pr_monitoring') ? [...plan, 'github.auth'] : plan;
}

/** The command line of the detached child: the same options without --detach. */
function childArgs(o: RunCommandOptions): string[] {
  const value = (flag: string, v: string | number | undefined) => (v === undefined ? [] : [flag, String(v)]);
  return [
    ...value('--config', o.configPath),
    ...value('--runs-dir', o.runsDir),
    ...value('--log-level', o.logLevel),
    'run',
    ...(o.unattended ? ['--unattended'] : []),
    ...(o.dryRun ? ['--dry-run'] : []),
    ...value('--max-tasks', o.maxTasks),
    ...value('--max-duration', o.maxDuration),
    ...value('--workflows', o.workflows),
    ...value('--start-at', o.startAt),
  ];
}

export async function runStartCommand(o: RunCommandOptions, deps: CliDeps = {}): Promise<ExitCode> {
  const c = commandEnv(deps);
  const { cwd, env, io } = c;
  if (o.cron) {
    if (o.json)
      io.stdout(
        JSON.stringify({ ok: false, code: 'NOT_IMPLEMENTED', message: CRON_NOT_IMPLEMENTED.message }),
      );
    else io.stderr(`${CRON_NOT_IMPLEMENTED.message}. Use --start-at <ISO8601> for a delayed start.`);
    return EXIT_USAGE;
  }
  const named = o.workflows
    ?.split(',')
    .map((w) => w.trim())
    .filter(Boolean);
  if (named && (!named.length || named.some((w) => !WORKFLOWS.includes(w as WorkflowKind)))) {
    io.stderr(`Invalid --workflows value: "${o.workflows}". Allowed: ${WORKFLOWS.join(', ')}.`);
    return EXIT_USAGE;
  }
  let startAt: Date | undefined;
  if (o.startAt) {
    const at = parseStartAt(o.startAt);
    // The parent of a detached run has checked it; the time may pass while the child starts.
    if (at.ok) startAt = at.value;
    else if (!o.internalChild) return reportFailure(io, at.error, o.json);
  }

  const loaded = loadConfig(c, o, {
    ...(o.maxTasks !== undefined ? { maxTasks: o.maxTasks } : {}),
    ...(o.maxDuration !== undefined ? { maxDurationMinutes: o.maxDuration } : {}),
    ...(named ? { workflows: named } : {}),
  });
  if (!loaded.ok) return reportFailure(io, loaded.error, o.json);
  const config: NightGuardConfig = loaded.value;
  const workflows = selectedWorkflows(config);
  if (!workflows.length) {
    io.stderr('No workflow is enabled: set one under "workflows" in the configuration, or use --workflows.');
    return EXIT_CONFIG_OR_PREREQ;
  }
  const dryRun = Boolean(o.dryRun);

  // The detached child's parent has just made these (live) checks.
  if (!o.internalChild) {
    const checks = await runDoctorChecks({ only: prerequisites(workflows, dryRun), cwd, env, config }, deps);
    const failed = checks.filter((x) => x.required && x.status === 'fail');
    if (failed.length) {
      if (o.json)
        io.stdout(JSON.stringify({ ok: false, code: 'PREREQUISITES_FAILED', failedChecks: failed }));
      else
        io.stderr(
          ['Prerequisites failed, no run was started:', ...failed.map((x) => `  ${x.id}: ${x.detail}`)].join(
            '\n',
          ),
        );
      return EXIT_CONFIG_OR_PREREQ;
    }
  }
  const needGitHub =
    workflows.includes('pr_monitoring') ||
    (workflows.includes('tech_debt') && !dryRun && config.github.createPullRequests);
  const target = await openTarget({ config, cwd, env, needGitHub }, deps);
  if (!target.ok) return reportFailure(io, target.error, o.json, EXIT_CONFIG_OR_PREREQ);

  const runsDir = runsDirOf(c, o);
  const runId = o.runId ?? newRunId();
  const logPath = join(runsDir, runId, 'night-shift.log');
  const started = (pid: number, how: string) => {
    if (o.internalChild) return;
    if (o.json) io.stdout(JSON.stringify({ runId, pid, logPath }));
    else io.stdout(`Run ${runId} ${how}\nLog: ${logPath}`);
  };

  if (o.detach) {
    const child = await spawnDetached(
      { runId, entry: deps.entry ?? (process.argv[1] as string), args: childArgs(o), logPath, cwd },
      new FileStateStore({ runsDir }),
    );
    if (!child.ok) {
      const code = child.error.details?.exitCode;
      return reportFailure(
        io,
        child.error,
        o.json,
        typeof code === 'number' && code > 0 ? (code as ExitCode) : EXIT_FAILED,
      );
    }
    started(child.value.pid, `started in the background (pid ${child.value.pid})`);
    return EXIT_OK;
  }

  const options: RunOptions = {
    unattended: Boolean(o.unattended),
    detach: Boolean(o.internalChild),
    maxDurationMinutes: config.limits.maxDurationMinutes,
    maxTasks: config.limits.maxTasksPerRun,
    dryRun,
    ...(startAt ? { startAt: startAt.toISOString() } : {}),
    workflows,
  };
  const run = composeRun({ runId, config, cwd, env, runsDir, target: target.value }, deps);
  if (!o.internalChild && !o.json)
    run.bus.subscribe((e) => {
      if (e.type === 'session.scheduled') io.stdout(`Run ${runId} waits until ${String(e.data.startAt)}`);
    });
  const out = await runSession({
    ...run.session,
    session: {
      runId,
      repositoryId: target.value.repository.repositoryId,
      baseSha: target.value.branches.defaultBranchSha,
      options,
      configHash: computeConfigHash(config),
    },
    ...(startAt ? { startAt } : {}),
    onStarted: () => started(process.pid, 'started'),
  });
  await run.close();
  return reportOutcome(io, out, o.json);
}
