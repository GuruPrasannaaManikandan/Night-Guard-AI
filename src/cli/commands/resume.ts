/**
 * `nightguard resume` (F93): `resumeSession` takes the lock, plans, applies the plan and continues the run.
 * `--dry-run` plans on a copy of the run directory, so the run itself is not touched.
 */
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RecoveryRecord } from '../../contracts/persistence.js';
import { makeError } from '../../core/errors.js';
import { isPidAlive, resumeSession, spawnDetached } from '../../orchestration/index.js';
import { FileStateStore } from '../../persistence/FileStateStore.js';
import { composeRun, openTarget } from '../compose.js';
import type { CliDeps, CliIo } from '../deps.js';
import { EXIT_CONFIG_OR_PREREQ, EXIT_FAILED, EXIT_OK, EXIT_USAGE, type ExitCode } from '../exitCodes.js';
import {
  LIVE_SESSION_STATES,
  commandEnv,
  loadConfig,
  loadRun,
  reportFailure,
  reportOutcome,
  runsDirOf,
  type GlobalOptions,
} from '../shared.js';
import { runDoctorChecks } from './doctor.js';
import { prerequisites } from './run.js';

export interface ResumeCommandOptions extends GlobalOptions {
  runId?: string;
  dryRun?: boolean;
  detach?: boolean;
  internalChild?: boolean;
}

function printPlan(io: CliIo, r: RecoveryRecord): void {
  io.stdout(
    [
      `Recovery plan for ${r.runId} (from checkpoint #${r.fromCheckpointSeq}):`,
      `  Outcome: ${r.outcome}`,
      `  Finished before, kept: ${r.completed.length}`,
      `  To resume: ${r.toResume.length}`,
      ...r.toResume.map((t) => `    - ${t.taskId} (${t.action})`),
      ...(r.needsHuman.length ? [`  Needs human review: ${r.needsHuman.length}`] : []),
      ...r.needsHuman.map((t) => `    - ${t.taskId}: ${t.reason}`),
    ].join('\n'),
  );
}

export async function runResumeCommand(o: ResumeCommandOptions, deps: CliDeps = {}): Promise<ExitCode> {
  const c = commandEnv(deps);
  const { cwd, env, io } = c;
  const runId = o.runId?.trim();
  if (!runId) {
    io.stderr('Missing required option: --run-id <id>');
    return EXIT_USAGE;
  }
  const runsDir = runsDirOf(c, o);
  const state = await loadRun(runsDir, runId);
  // A corrupt state may be rebuilt from a checkpoint; that is for the recovery plan to decide.
  if (!state.ok && state.error.code !== 'STATE_CORRUPT') return reportFailure(io, state.error, o.json);

  // The plan of a run that is still working would call its running tasks interrupted. A real resume gets the
  // same answer from the lock.
  if (o.dryRun && state.ok) {
    const { state: now, host } = state.value.session;
    if (LIVE_SESSION_STATES.includes(now) && isPidAlive(host.pid))
      return reportFailure(
        io,
        makeError(
          'RUN_LOCKED',
          `Run ${runId} is still ${now} (pid ${host.pid}); there is nothing to recover.`,
          'cli/resume',
          'plan',
          { runId },
        ),
        o.json,
      );
  }

  const loaded = loadConfig(c, o);
  if (!loaded.ok) return reportFailure(io, loaded.error, o.json);
  const config = loaded.value;
  const options = state.ok ? state.value.session.options : undefined;
  const workflows = options?.workflows ?? ['tech_debt' as const];
  if (!o.dryRun && !o.internalChild) {
    const only = prerequisites(workflows, options?.dryRun ?? false);
    const failed = (await runDoctorChecks({ only, cwd, env, config }, deps)).filter(
      (x) => x.required && x.status === 'fail',
    );
    if (failed.length) {
      if (o.json)
        io.stdout(JSON.stringify({ ok: false, code: 'PREREQUISITES_FAILED', failedChecks: failed }));
      else
        io.stderr(
          ['Prerequisites failed, nothing was resumed:', ...failed.map((x) => `  ${x.id}: ${x.detail}`)].join(
            '\n',
          ),
        );
      return EXIT_CONFIG_OR_PREREQ;
    }
  }
  const needGitHub =
    workflows.includes('pr_monitoring') ||
    (workflows.includes('tech_debt') && !options?.dryRun && config.github.createPullRequests);
  const target = await openTarget({ config, cwd, env, needGitHub }, deps);
  if (!target.ok) return reportFailure(io, target.error, o.json, EXIT_CONFIG_OR_PREREQ);
  const compose = (dir: string) =>
    composeRun({ runId, config, cwd, env, runsDir: dir, target: target.value }, deps);

  if (o.dryRun) {
    const copy = await mkdtemp(join(tmpdir(), 'ng-resume-plan-'));
    try {
      await cp(join(runsDir, runId), join(copy, runId), { recursive: true });
      const run = compose(copy);
      const plan = await run.recovery.plan(runId);
      await run.close();
      if (!plan.ok) return reportFailure(io, plan.error, o.json);
      if (o.json) io.stdout(JSON.stringify({ ok: true, dryRun: true, recovery: plan.value }, null, 2));
      else printPlan(io, plan.value);
      return EXIT_OK;
    } finally {
      await rm(copy, { recursive: true, force: true });
    }
  }

  if (o.detach) {
    const store = new FileStateStore({ runsDir });
    let afterSeq = 0;
    for await (const e of store.readEvents(runId)) afterSeq = e.seq;
    const logPath = join(runsDir, runId, 'night-shift.log');
    const globals = [
      ...(o.configPath ? ['--config', o.configPath] : []),
      ...(o.runsDir ? ['--runs-dir', o.runsDir] : []),
      ...(o.logLevel ? ['--log-level', o.logLevel] : []),
    ];
    const child = await spawnDetached(
      {
        runId,
        entry: deps.entry ?? (process.argv[1] as string),
        args: [...globals, 'resume'],
        logPath,
        cwd,
        afterSeq,
        startedBy: ['recovery.completed'],
        waitMs: 120_000,
      },
      store,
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
    if (o.json) io.stdout(JSON.stringify({ runId, pid: child.value.pid, logPath }));
    else io.stdout(`Run ${runId} resumed in the background (pid ${child.value.pid})\nLog: ${logPath}`);
    return EXIT_OK;
  }

  const run = compose(runsDir);
  const out = await resumeSession({
    ...run.session,
    runId,
    repositoryId: target.value.repository.repositoryId,
    onPlanned: (record) => {
      if (o.json) io.stdout(JSON.stringify({ runId, recovery: record }));
      else printPlan(io, record);
    },
  });
  await run.close();
  return reportOutcome(io, out, o.json);
}
