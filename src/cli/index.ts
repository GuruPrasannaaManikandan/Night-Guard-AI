import { Command, CommanderError, Option } from 'commander';
import { loadDotEnv } from '../config/index.js';
import { runConfigShowCommand } from './commands/config.js';
import { runDoctorCommand } from './commands/doctor.js';
import { runInitCommand } from './commands/init.js';
import { runLogsCommand } from './commands/logs.js';
import { runReportCommand } from './commands/report.js';
import { runResumeCommand } from './commands/resume.js';
import { runStartCommand } from './commands/run.js';
import { runStatusCommand } from './commands/status.js';
import { runStopCommand } from './commands/stop.js';
import { defaultCliIo, type CliDeps } from './deps.js';
import { EXIT_OK, EXIT_USAGE, type ExitCode } from './exitCodes.js';

export interface GlobalCliOptions {
  config?: string;
  runsDir?: string;
  json?: boolean;
  logLevel?: 'debug' | 'info' | 'warn' | 'error';
  color?: boolean;
}

function parseIntOption(value: string, flagName: string): number {
  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed) || parsed <= 0) {
    throw new CommanderError(
      EXIT_USAGE,
      'nightguard.invalidNumber',
      `${flagName} must be a positive integer`,
    );
  }
  return parsed;
}

export function createProgram(deps: CliDeps = {}): {
  program: Command;
  getExitCode: () => ExitCode;
} {
  let exitCode: ExitCode = EXIT_OK;
  const io = deps.io ?? defaultCliIo;

  const program = new Command();
  program
    .name('nightguard')
    .description('NightGuard AI — Autonomous Overnight Software Maintenance Platform')
    .version('0.1.0')
    .option('--config <path>', 'Path to nightguard.config.json')
    .option('--runs-dir <dir>', 'Directory where NightGuard runs are stored')
    .option('--json', 'Emit machine-readable JSON output')
    .option('--log-level <lvl>', 'Log level (debug|info|warn|error)')
    .option('--no-color', 'Disable colored output')
    .exitOverride()
    .configureOutput({
      writeOut: (str) => io.stdout(str.replace(/\r?\n$/, '')),
      writeErr: (str) => io.stderr(str.replace(/\r?\n$/, '')),
    });

  const globals = (): GlobalCliOptions => program.opts<GlobalCliOptions>();

  program
    .command('init')
    .description('Create NightGuard configuration scaffold')
    .option('--repo <path>', 'Target repository path')
    .option('--force', 'Overwrite existing configuration files')
    .option('--yes', 'Accept defaults without prompting')
    .action(async (cmdOpts: { repo?: string; force?: boolean; yes?: boolean }) => {
      const g = globals();
      exitCode = await runInitCommand(
        {
          repo: cmdOpts.repo,
          force: cmdOpts.force,
          yes: cmdOpts.yes,
          json: g.json,
          configPath: g.config,
        },
        deps,
      );
    });

  program
    .command('doctor')
    .description('Validate environment and external integrations with live checks')
    .option('--only <checks>', 'Comma-separated list of check IDs to run')
    .option('--json', 'Emit JSON report')
    .action(async (cmdOpts: { only?: string; json?: boolean }) => {
      const g = globals();
      exitCode = await runDoctorCommand(
        {
          only: cmdOpts.only,
          json: cmdOpts.json ?? g.json,
          configPath: g.config,
          runsDir: g.runsDir,
          logLevel: g.logLevel,
        },
        deps,
      );
    });

  program
    .command('run')
    .description('Start an autonomous maintenance session')
    .option('--unattended', 'Run in unattended overnight mode')
    .option('--detach', 'Run in background detached from terminal')
    .option('--max-tasks <n>', 'Maximum tasks to process in this run', (v) =>
      parseIntOption(v, '--max-tasks'),
    )
    .option('--max-duration <min>', 'Maximum session duration in minutes', (v) =>
      parseIntOption(v, '--max-duration'),
    )
    .option('--workflows <list>', 'Comma-separated workflow kinds')
    .option('--dry-run', 'Scan and plan without running Tirion repairs')
    .option('--start-at <iso>', 'Delay session start until ISO-8601 timestamp')
    .option('--cron <expr>', 'Cron expression (deferred P2)')
    .addOption(new Option('--internal-child').hideHelp())
    .addOption(new Option('--run-id <id>').hideHelp())
    .option('--json', 'Emit JSON output')
    .action(
      async (cmdOpts: {
        unattended?: boolean;
        detach?: boolean;
        maxTasks?: number;
        maxDuration?: number;
        workflows?: string;
        dryRun?: boolean;
        startAt?: string;
        cron?: string;
        internalChild?: boolean;
        runId?: string;
        json?: boolean;
      }) => {
        const g = globals();
        exitCode = await runStartCommand(
          {
            ...cmdOpts,
            json: cmdOpts.json ?? g.json,
            configPath: g.config,
            runsDir: g.runsDir,
            logLevel: g.logLevel,
          },
          deps,
        );
      },
    );

  program
    .command('status')
    .description('Show progress for a NightGuard run')
    .option('--run-id <id>', 'Run ID (defaults to latest)')
    .option('--history', 'Include attempt history records')
    .option('--watch', 'Continuously watch run progress')
    .option('--json', 'Emit JSON output')
    .action(async (cmdOpts: { runId?: string; history?: boolean; watch?: boolean; json?: boolean }) => {
      const g = globals();
      exitCode = await runStatusCommand(
        {
          runId: cmdOpts.runId,
          history: cmdOpts.history,
          watch: cmdOpts.watch,
          json: cmdOpts.json ?? g.json,
          runsDir: g.runsDir,
          configPath: g.config,
        },
        deps,
      );
    });

  program
    .command('logs')
    .description('Read and filter logs for a NightGuard run')
    .option('--run-id <id>', 'Run ID (defaults to latest)')
    .option('--follow', 'Stream appended log lines')
    .option('--level <lvl>', 'Minimum log level (debug|info|warn|error)')
    .option('--task <taskId>', 'Filter by task ID')
    .option('--agent <agentId>', 'Filter by agent ID')
    .option('--since <iso>', 'Filter records since ISO-8601 timestamp')
    .option('--json', 'Emit raw JSON events/records')
    .action(
      async (cmdOpts: {
        runId?: string;
        follow?: boolean;
        level?: string;
        task?: string;
        agent?: string;
        since?: string;
        json?: boolean;
      }) => {
        const g = globals();
        exitCode = await runLogsCommand(
          {
            ...cmdOpts,
            json: cmdOpts.json ?? g.json,
            configPath: g.config,
            runsDir: g.runsDir,
          },
          deps,
        );
      },
    );

  program
    .command('resume')
    .description('Recover and resume an interrupted NightGuard run')
    .option('--run-id <id>', 'Run ID to recover (required)')
    .option('--dry-run', 'Print RecoveryRecord without modifying state')
    .option('--detach', 'Resume in detached background mode')
    .addOption(new Option('--internal-child').hideHelp())
    .option('--json', 'Emit JSON output')
    .action(
      async (cmdOpts: {
        runId?: string;
        dryRun?: boolean;
        detach?: boolean;
        internalChild?: boolean;
        json?: boolean;
      }) => {
        const g = globals();
        exitCode = await runResumeCommand(
          {
            ...cmdOpts,
            json: cmdOpts.json ?? g.json,
            runsDir: g.runsDir,
            configPath: g.config,
            logLevel: g.logLevel,
          },
          deps,
        );
      },
    );

  program
    .command('report')
    .description('Generate morning report in Markdown, JSON, and/or HTML')
    .option('--run-id <id>', 'Run ID (defaults to latest)')
    .option('--format <fmt>', 'Output format: md|json|html|all', 'all')
    .option('--out <dir>', 'Output directory (defaults to runs/<runId>/)')
    .option('--open', 'Open generated HTML report')
    .option('--json', 'Emit JSON output')
    .action(
      async (cmdOpts: { runId?: string; format?: string; out?: string; open?: boolean; json?: boolean }) => {
        const g = globals();
        exitCode = await runReportCommand(
          {
            runId: cmdOpts.runId,
            format: cmdOpts.format,
            out: cmdOpts.out,
            open: cmdOpts.open,
            json: cmdOpts.json ?? g.json,
            configPath: g.config,
            runsDir: g.runsDir,
          },
          deps,
        );
      },
    );

  program
    .command('stop')
    .description('Request graceful shutdown of an active run')
    .option('--run-id <id>', 'Run ID (defaults to latest)')
    .option('--json', 'Emit JSON output')
    .action(async (cmdOpts: { runId?: string; json?: boolean }) => {
      const g = globals();
      exitCode = await runStopCommand(
        {
          runId: cmdOpts.runId,
          json: cmdOpts.json ?? g.json,
          configPath: g.config,
          runsDir: g.runsDir,
        },
        deps,
      );
    });

  const configCmd = program.command('config').description('Inspect NightGuard configuration');
  configCmd
    .command('show')
    .description('Display effective configuration with secrets masked')
    .option('--json', 'Emit JSON output')
    .action(async (cmdOpts: { json?: boolean }) => {
      const g = globals();
      exitCode = await runConfigShowCommand(
        {
          configPath: g.config,
          runsDir: g.runsDir,
          logLevel: g.logLevel,
          json: cmdOpts.json ?? g.json,
        },
        deps,
      );
    });

  return { program, getExitCode: () => exitCode };
}

export async function main(argv: string[] = process.argv, deps: CliDeps = {}): Promise<ExitCode> {
  if (deps.env === undefined) loadDotEnv(deps.cwd ?? process.cwd());
  const { program, getExitCode } = createProgram(deps);
  try {
    await program.parseAsync(argv);
    return getExitCode();
  } catch (e) {
    if (e instanceof CommanderError) {
      if (e.code === 'commander.helpDisplayed' || e.code === 'commander.version') {
        return EXIT_OK;
      }
      return EXIT_USAGE;
    }
    const io = deps.io ?? defaultCliIo;
    io.stderr(e instanceof Error ? e.message : String(e));
    return EXIT_USAGE;
  }
}

export * from './exitCodes.js';
export * from './deps.js';
export { runInitCommand } from './commands/init.js';
export {
  runDoctorCommand,
  runDoctorChecks,
  ALL_DOCTOR_CHECK_IDS,
  type DoctorCheckResult,
  type DoctorReport,
} from './commands/doctor.js';
export { runStartCommand } from './commands/run.js';
export { runStatusCommand, buildRunStatus } from './commands/status.js';
export { runLogsCommand } from './commands/logs.js';
export { runResumeCommand } from './commands/resume.js';
export { runReportCommand } from './commands/report.js';
export { runStopCommand } from './commands/stop.js';
export { runConfigShowCommand } from './commands/config.js';
