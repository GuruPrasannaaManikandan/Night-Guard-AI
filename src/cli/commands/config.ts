import { buildEffectiveConfigView, ConfigLoader } from '../../config/ConfigLoader.js';
import { defaultCliIo } from '../deps.js';
import type { CliDeps } from '../deps.js';
import { EXIT_CONFIG_OR_PREREQ, EXIT_OK } from '../exitCodes.js';
import type { ExitCode } from '../exitCodes.js';

export interface ConfigShowOptions {
  configPath?: string;
  runsDir?: string;
  logLevel?: 'debug' | 'info' | 'warn' | 'error';
  json?: boolean;
}

export async function runConfigShowCommand(
  options: ConfigShowOptions,
  deps: CliDeps = {},
): Promise<ExitCode> {
  const cwd = deps.cwd ?? process.cwd();
  const env = deps.env ?? process.env;
  const io = deps.io ?? defaultCliIo;

  const loader = new ConfigLoader();
  const res = loader.load({
    cwd,
    env,
    cli: {
      configPath: options.configPath,
      runsDir: options.runsDir,
      logLevel: options.logLevel,
    },
    allowMissingDefault: false,
  });

  if (!res.ok) {
    if (options.json) {
      io.stdout(JSON.stringify({ ok: false, error: res.error }));
    } else {
      io.stderr(`[${res.error.code}] ${res.error.message}`);
    }
    return EXIT_CONFIG_OR_PREREQ;
  }

  const view = buildEffectiveConfigView(res.value, env);

  if (options.json) {
    io.stdout(JSON.stringify(view, null, 2));
  } else {
    io.stdout(`Config Hash: ${view.configHash}`);
    io.stdout('');
    io.stdout('Effective Configuration:');
    io.stdout(JSON.stringify(view.config, null, 2));
    io.stdout('');
    io.stdout('Environment Secrets (masked):');
    for (const [k, v] of Object.entries(view.secrets)) {
      io.stdout(`  ${k}: ${v ?? '(not set)'}`);
    }
  }

  return EXIT_OK;
}
