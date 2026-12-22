import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DEFAULT_CONFIG } from '../../config/defaults.js';
import { detectPackageJsonCommands } from '../../repository/index.js';
import { defaultCliIo, type CliDeps } from '../deps.js';
import { EXIT_CONFIG_OR_PREREQ, EXIT_OK, type ExitCode } from '../exitCodes.js';

export interface InitCommandOptions {
  repo?: string;
  force?: boolean;
  yes?: boolean;
  json?: boolean;
  configPath?: string;
}

const ENV_EXAMPLE_CONTENT = `# GitHub fine-grained PAT (Metadata: read, Contents: read/write, Pull requests: read/write, Checks: read, Actions: read)
GITHUB_TOKEN=

# SonarQube Cloud user token
SONAR_TOKEN=

# Omega LLM model and provider API key
OMEGA_MODEL=openai:gpt-4o-mini
OPENAI_API_KEY=
ANTHROPIC_API_KEY=
OMEGA_STORE_KEY=

# Tirion credentials JSON (optional if configured via \`tirion auth login\`)
TIRION_CREDENTIALS_JSON=

# Optional NightGuard overrides
NIGHTGUARD_CONFIG=
NIGHTGUARD_RUNS_DIR=
NIGHTGUARD_LOG_LEVEL=info
`;

const GITIGNORE_ENTRIES = ['.nightguard/', '.env', 'runs/*/'];

export async function runInitCommand(options: InitCommandOptions, deps: CliDeps = {}): Promise<ExitCode> {
  const cwd = deps.cwd ?? process.cwd();
  const io = deps.io ?? defaultCliIo;
  const configPath = resolve(cwd, options.configPath ?? 'nightguard.config.json');
  const envExamplePath = resolve(cwd, '.env.example');
  const gitignorePath = resolve(cwd, '.gitignore');

  if (existsSync(configPath) && !options.force) {
    const message = `NightGuard is already initialised (${configPath} already exists). Left untouched; pass --force to overwrite.`;
    if (options.json) {
      io.stdout(
        JSON.stringify({
          ok: false,
          code: 'CONFIG_EXISTS',
          message,
          path: configPath,
        }),
      );
    } else {
      io.stderr(message);
    }
    return EXIT_CONFIG_OR_PREREQ;
  }

  const detected = detectPackageJsonCommands(resolve(cwd, options.repo ?? DEFAULT_CONFIG.repository.path));
  const scaffold = {
    $schema: './schemas/nightguard.config.schema.json',
    ...DEFAULT_CONFIG,
    repository: {
      ...DEFAULT_CONFIG.repository,
      path: options.repo ?? DEFAULT_CONFIG.repository.path,
    },
    // Written for reading and changing; without them the run detects the same scripts.
    verification: {
      ...DEFAULT_CONFIG.verification,
      ...(detected.build ? { buildCommand: detected.build } : {}),
      ...(detected.test ? { testCommand: detected.test } : {}),
    },
  };

  const createdOrUpdated: string[] = [];

  writeFileSync(configPath, `${JSON.stringify(scaffold, null, 2)}\n`, 'utf8');
  createdOrUpdated.push(configPath);

  if (!existsSync(envExamplePath) || options.force) {
    writeFileSync(envExamplePath, ENV_EXAMPLE_CONTENT, 'utf8');
    createdOrUpdated.push(envExamplePath);
  }

  // Append-only .gitignore update
  const existingLines = existsSync(gitignorePath)
    ? readFileSync(gitignorePath, 'utf8')
        .split(/\r?\n/)
        .map((l) => l.trim())
    : [];
  const missingEntries = GITIGNORE_ENTRIES.filter((entry) => !existingLines.includes(entry));

  if (!existsSync(gitignorePath)) {
    writeFileSync(gitignorePath, `${GITIGNORE_ENTRIES.join('\n')}\n`, 'utf8');
    createdOrUpdated.push(gitignorePath);
  } else if (missingEntries.length > 0) {
    const existingRaw = readFileSync(gitignorePath, 'utf8');
    const prefix = existingRaw.length > 0 && !existingRaw.endsWith('\n') ? '\n' : '';
    appendFileSync(gitignorePath, `${prefix}${missingEntries.join('\n')}\n`, 'utf8');
    createdOrUpdated.push(gitignorePath);
  }

  if (options.json) {
    io.stdout(
      JSON.stringify({
        ok: true,
        files: createdOrUpdated,
      }),
    );
  } else {
    io.stdout('NightGuard initialised:');
    for (const f of createdOrUpdated) {
      io.stdout(`  - ${f}`);
    }
  }

  return EXIT_OK;
}
