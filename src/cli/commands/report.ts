import { join, resolve } from 'node:path';
import { execa } from 'execa';
import { ReportBuilder } from '../../reporting/ReportBuilder.js';
import { ReportRenderer } from '../../reporting/ReportRenderer.js';
import type { ReportFormat } from '../../reporting/ReportRenderer.js';
import { defaultCliIo } from '../deps.js';
import type { CliDeps } from '../deps.js';
import { EXIT_FAILED, EXIT_NOT_FOUND, EXIT_OK, EXIT_STATE_CORRUPT, EXIT_USAGE } from '../exitCodes.js';
import type { ExitCode } from '../exitCodes.js';
import { resolveRunId, resolveRunsDir } from '../runLocator.js';

export interface ReportCommandOptions {
  runId?: string;
  format?: string;
  out?: string;
  open?: boolean;
  json?: boolean;
  runsDir?: string;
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
  const cwd = deps.cwd ?? process.cwd();
  const env = deps.env ?? process.env;
  const io = deps.io ?? defaultCliIo;
  const runsDir = resolveRunsDir(cwd, options.runsDir, env['NIGHTGUARD_RUNS_DIR']);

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
  const builder = new ReportBuilder({
    runsDir,
    getQualityGate: deps.sonarClient ? (branch) => deps.sonarClient!.getQualityGate({ branch }) : undefined,
  });

  const buildRes = await builder.build(runId);
  if (!buildRes.ok) {
    if (options.json) {
      io.stdout(JSON.stringify({ ok: false, error: buildRes.error }));
    } else {
      io.stderr(`[${buildRes.error.code}] ${buildRes.error.message}`);
    }
    if (buildRes.error.code === 'RUN_NOT_FOUND') return EXIT_NOT_FOUND;
    if (buildRes.error.code === 'STATE_CORRUPT' || buildRes.error.code === 'STATE_INCOMPATIBLE') {
      return EXIT_STATE_CORRUPT;
    }
    return EXIT_FAILED;
  }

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
