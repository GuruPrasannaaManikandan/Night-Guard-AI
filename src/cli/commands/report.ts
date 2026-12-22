import { join, resolve } from 'node:path';
import { execa } from 'execa';
import { ReportRenderer, type ReportFormat } from '../../reporting/ReportRenderer.js';
import { type CliDeps } from '../deps.js';
import { EXIT_FAILED, EXIT_NOT_FOUND, EXIT_OK, EXIT_USAGE, type ExitCode } from '../exitCodes.js';
import { openTarget, reportBuilderFor } from '../compose.js';
import { resolveRunId } from '../runLocator.js';
import { commandEnv, loadConfig, reportFailure, runsDirOf } from '../shared.js';

export interface ReportCommandOptions {
  runId?: string;
  format?: string;
  out?: string;
  open?: boolean;
  json?: boolean;
  runsDir?: string;
  configPath?: string;
}

const VALID_FORMATS = new Set<ReportFormat>(['md', 'json', 'html', 'all']);

async function openFileInDefaultApp(filePath: string): Promise<void> {
  if (process.platform === 'win32') {
    await execa('cmd', ['/c', 'start', '', filePath], { reject: false, shell: false });
  } else if (process.platform === 'darwin') {
    await execa('open', [filePath], { reject: false, shell: false });
  } else {
    await execa('xdg-open', [filePath], { reject: false, shell: false });
  }
}

export async function runReportCommand(options: ReportCommandOptions, deps: CliDeps = {}): Promise<ExitCode> {
  const c = commandEnv(deps);
  const { cwd, env, io } = c;
  const runsDir = runsDirOf(c, options);

  const formatRaw = (options.format ?? 'all').toLowerCase() as ReportFormat;
  if (!VALID_FORMATS.has(formatRaw)) {
    io.stderr(`Invalid --format "${options.format}". Expected one of: md, json, html, all.`);
    return EXIT_USAGE;
  }

  const runIdRes = resolveRunId(runsDir, options.runId);
  if (!runIdRes.ok) {
    if (options.json) {
      io.stdout(JSON.stringify({ ok: false, error: runIdRes.error }));
    } else {
      io.stderr(`[${runIdRes.error.code}] ${runIdRes.error.message}`);
    }
    return EXIT_NOT_FOUND;
  }

  const runId = runIdRes.value;
  // Names the repository when it can still be found; the numbers come from the run's own files.
  const config = loadConfig(c, options);
  const target = config.ok
    ? await openTarget({ config: config.value, cwd, env, needGitHub: false }, deps)
    : undefined;
  const buildRes = await reportBuilderFor({
    runsDir,
    env,
    ...(config.ok ? { config: config.value } : {}),
    ...(target?.ok
      ? { repository: target.value.repository, defaultBranch: target.value.branches.defaultBranch }
      : {}),
  }).build(runId);
  if (!buildRes.ok) return reportFailure(io, buildRes.error, options.json);

  const outDir = options.out ? resolve(cwd, options.out) : join(runsDir, runId);
  const renderer = new ReportRenderer();
  const renderRes = await renderer.render(buildRes.value, {
    format: formatRaw,
    outDir,
  });

  if (!renderRes.ok) {
    if (options.json) {
      io.stdout(JSON.stringify({ ok: false, error: renderRes.error }));
    } else {
      io.stderr(`[${renderRes.error.code}] ${renderRes.error.message}`);
    }
    return EXIT_FAILED;
  }

  if (options.open) {
    const htmlFile = renderRes.value.find((f) => f.format === 'html') ?? renderRes.value[0];
    if (htmlFile) {
      await openFileInDefaultApp(htmlFile.path);
    }
  }

  if (options.json) {
    io.stdout(
      JSON.stringify(
        {
          ok: true,
          runId,
          files: renderRes.value,
        },
        null,
        2,
      ),
    );
  } else {
    io.stdout(`Report generated for run ${runId}:`);
    for (const file of renderRes.value) {
      io.stdout(`  [${file.format}] ${file.path}`);
    }
  }

  return EXIT_OK;
}
