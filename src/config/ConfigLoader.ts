import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import dotenv from 'dotenv';
import type { ZodIssue } from 'zod';
import { err, makeError, ok, type Result } from '../contracts/index.js';
import { SECRET_ENV_KEYS, SECRET_REGEX_SOURCES } from '../logging/Redactor.js';
import { NightGuardConfigSchema, type NightGuardConfig } from './schema.js';

export interface ConfigCliOverrides {
  configPath?: string;
  runsDir?: string;
  logLevel?: 'debug' | 'info' | 'warn' | 'error';
  repoPath?: string;
  maxTasks?: number;
  maxDurationMinutes?: number;
  workflows?: string[];
}

export interface ConfigLoadOptions {
  cwd?: string;
  cli?: ConfigCliOverrides;
  env?: Record<string, string | undefined>;
  loadDotEnv?: boolean;
  allowMissingDefault?: boolean;
}

const SECRET_KEY_NAME_REGEX = /(token|secret|apikey|api_key|password|credential)/i;

function deepFreeze<T>(obj: T): T {
  if (obj === null || typeof obj !== 'object') {
    return obj;
  }
  Object.freeze(obj);
  for (const value of Object.values(obj as Record<string, unknown>)) {
    deepFreeze(value);
  }
  return obj;
}

function scanObjectForSecrets(
  value: unknown,
  path: string[] = [],
): { jsonPath: string; reason: string } | null {
  if (typeof value === 'string') {
    for (const src of SECRET_REGEX_SOURCES) {
      if (new RegExp(src).test(value)) {
        return {
          jsonPath: path.join('.') || '$',
          reason: 'matches secret token pattern',
        };
      }
    }
    return null;
  }

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = scanObjectForSecrets(value[i], [...path, `[${i}]`]);
      if (hit) return hit;
    }
    return null;
  }

  if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const childPath = [...path, key];
      if (
        SECRET_KEY_NAME_REGEX.test(key) &&
        typeof child === 'string' &&
        child.trim().length > 0
      ) {
        return {
          jsonPath: childPath.join('.'),
          reason: `secret-named key "${key}" must be supplied via environment variable, not config file`,
        };
      }
      const hit = scanObjectForSecrets(child, childPath);
      if (hit) return hit;
    }
  }

  return null;
}

function formatZodIssue(issue: ZodIssue): string {
  const path = issue.path.length > 0 ? issue.path.join('.') : '<root>';
  let hint = '';

  if (issue.code === 'invalid_type') {
    hint = ` (expected ${issue.expected}, received ${issue.received})`;
  } else if (issue.code === 'unrecognized_keys') {
    hint = ` (unknown keys: ${issue.keys.join(', ')}; remove unsupported or unsafe keys)`;
  } else if (issue.code === 'too_big') {
    hint = ` (maximum allowed: ${issue.maximum})`;
  } else if (issue.code === 'too_small') {
    hint = ` (minimum allowed: ${issue.minimum})`;
  } else if (issue.code === 'invalid_enum_value') {
    hint = ` (allowed values: ${issue.options.join(', ')})`;
  }

  const example = exampleForPath(path);
  return `${path}: ${issue.message}${hint}${example ? ` — example: ${example}` : ''}`;
}

function exampleForPath(path: string): string | undefined {
  const examples: Record<string, string> = {
    'repository.path': '"../target-repo"',
    'limits.maxConcurrentTasks': '1 (integer 1..3)',
    'limits.maxTasksPerRun': '20 (integer 1..100)',
    'limits.maxAttempts': '2 (integer 1..5)',
    'limits.maxDurationMinutes': '480 (integer 1..720)',
    'tirion.permissionMode': '"fail-on-ask"',
    'tirion.timeoutSec': '900 (integer 10..3600)',
    'logging.level': '"info"',
    'verification.buildCommand': '"npm run build"',
    'verification.testCommand': '"npm test"',
  };
  return examples[path];
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function cloneJsonObject(v: Record<string, unknown>): Record<string, unknown> {
  return structuredClone(v);
}

function ensureSection(root: Record<string, unknown>, key: string): Record<string, unknown> {
  if (!isPlainObject(root[key])) {
    root[key] = {};
  }
  return root[key] as Record<string, unknown>;
}

export function maskSecretValue(value: string | undefined): string | null {
  if (!value || value.length === 0) return null;
  if (value.length <= 8) {
    return '****';
  }
  const underscoreIdx = value.indexOf('_');
  if (underscoreIdx > 0 && underscoreIdx <= 10 && value.length - underscoreIdx > 5) {
    const prefix = value.slice(0, underscoreIdx + 1);
    const suffix = value.slice(-4);
    return `${prefix}****${suffix}`;
  }
  if (value.startsWith('sk-') && value.length > 7) {
    return `sk-****${value.slice(-4)}`;
  }
  return `${value.slice(0, 3)}****${value.slice(-4)}`;
}

export function computeConfigHash(config: NightGuardConfig): string {
  const normalized = JSON.stringify(config, Object.keys(config).sort());
  return createHash('sha256').update(normalized).digest('hex');
}

export function buildEffectiveConfigView(
  config: NightGuardConfig,
  env: Record<string, string | undefined> = process.env,
): {
  config: NightGuardConfig;
  secrets: Record<string, string | null>;
  configHash: string;
} {
  const secrets: Record<string, string | null> = {};
  for (const key of SECRET_ENV_KEYS) {
    secrets[key] = maskSecretValue(env[key]);
  }
  return {
    config,
    secrets,
    configHash: computeConfigHash(config),
  };
}

export class ConfigLoader {
  load(options: ConfigLoadOptions = {}): Result<NightGuardConfig> {
    const cwd = options.cwd ?? process.cwd();
    const useProcessEnv = options.env === undefined;

    if (options.loadDotEnv !== false && useProcessEnv) {
      const dotEnvPath = resolve(cwd, '.env');
      if (existsSync(dotEnvPath)) {
        dotenv.config({ path: dotEnvPath, override: false });
      }
    }

    const env = options.env ?? process.env;
    const cli = options.cli ?? {};

    const explicitConfigPath = cli.configPath ?? env['NIGHTGUARD_CONFIG'];
    const configFilePath = resolve(cwd, explicitConfigPath ?? 'nightguard.config.json');

    let rawFileConfig: Record<string, unknown> = {};

    if (existsSync(configFilePath)) {
      let text: string;
      try {
        text = readFileSync(configFilePath, 'utf8');
      } catch (e) {
        return err(
          makeError({
            code: 'CONFIG_MISSING',
            category: 'config',
            message: `Could not read configuration file at ${configFilePath}: ${e instanceof Error ? e.message : String(e)}`,
            component: 'config/ConfigLoader',
            operation: 'load',
            retryable: false,
            details: { configFilePath },
          }),
        );
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (e) {
        return err(
          makeError({
            code: 'CONFIG_INVALID',
            category: 'config',
            message: `Malformed JSON in ${configFilePath}: ${e instanceof Error ? e.message : String(e)}`,
            component: 'config/ConfigLoader',
            operation: 'load',
            retryable: false,
            details: { configFilePath },
          }),
        );
      }

      if (!isPlainObject(parsed)) {
        return err(
          makeError({
            code: 'CONFIG_INVALID',
            category: 'config',
            message: `Configuration file ${configFilePath} must contain a JSON object at root.`,
            component: 'config/ConfigLoader',
            operation: 'load',
            retryable: false,
            details: { configFilePath },
          }),
        );
      }

      const secretHit = scanObjectForSecrets(parsed);
      if (secretHit) {
        return err(
          makeError({
            code: 'CONFIG_SECRET_IN_FILE',
            category: 'config',
            message: `Secret value detected in config file at "${secretHit.jsonPath}" (${secretHit.reason}). Secrets must only be provided via environment variables.`,
            component: 'config/ConfigLoader',
            operation: 'load',
            retryable: false,
            details: { jsonPath: secretHit.jsonPath, configFilePath },
          }),
        );
      }

      rawFileConfig = cloneJsonObject(parsed);
    } else if (explicitConfigPath || !options.allowMissingDefault) {
      return err(
        makeError({
          code: 'CONFIG_MISSING',
          category: 'config',
          message: `Configuration file not found at ${configFilePath}. Run "nightguard init" to create one.`,
          component: 'config/ConfigLoader',
          operation: 'load',
          retryable: false,
          details: { configFilePath },
        }),
      );
    }

    // Apply precedence: CLI > env > file > defaults (defaults applied by zod)
    const merged = cloneJsonObject(rawFileConfig);

    // 1. Environment overrides
    if (env['OMEGA_MODEL'] && env['OMEGA_MODEL'].trim().length > 0) {
      ensureSection(merged, 'omega')['model'] = env['OMEGA_MODEL'].trim();
    }
    if (env['NIGHTGUARD_RUNS_DIR'] && env['NIGHTGUARD_RUNS_DIR'].trim().length > 0) {
      ensureSection(merged, 'logging')['runsDir'] = env['NIGHTGUARD_RUNS_DIR'].trim();
    }
    if (env['NIGHTGUARD_LOG_LEVEL'] && env['NIGHTGUARD_LOG_LEVEL'].trim().length > 0) {
      ensureSection(merged, 'logging')['level'] = env['NIGHTGUARD_LOG_LEVEL'].trim();
    }
    if (env['NIGHTGUARD_REPO'] && env['NIGHTGUARD_REPO'].trim().length > 0) {
      ensureSection(merged, 'repository')['path'] = env['NIGHTGUARD_REPO'].trim();
    }

    // 2. CLI overrides (highest precedence)
    if (cli.runsDir !== undefined) {
      ensureSection(merged, 'logging')['runsDir'] = cli.runsDir;
    }
    if (cli.logLevel !== undefined) {
      ensureSection(merged, 'logging')['level'] = cli.logLevel;
    }
    if (cli.repoPath !== undefined) {
      ensureSection(merged, 'repository')['path'] = cli.repoPath;
    }
    if (cli.maxTasks !== undefined) {
      ensureSection(merged, 'limits')['maxTasksPerRun'] = cli.maxTasks;
    }
    if (cli.maxDurationMinutes !== undefined) {
      ensureSection(merged, 'limits')['maxDurationMinutes'] = cli.maxDurationMinutes;
    }
    if (cli.workflows !== undefined && cli.workflows.length > 0) {
      const wf = ensureSection(merged, 'workflows');
      wf['tech_debt'] = cli.workflows.includes('tech_debt');
      wf['pr_monitoring'] = cli.workflows.includes('pr_monitoring');
      wf['flaky_tests'] = cli.workflows.includes('flaky_tests');
      wf['dependencies'] = cli.workflows.includes('dependencies');
    }

    const result = NightGuardConfigSchema.safeParse(merged);
    if (!result.success) {
      const formattedIssues = result.error.issues.map(formatZodIssue);
      return err(
        makeError({
          code: 'CONFIG_INVALID',
          category: 'config',
          message: `Invalid NightGuard configuration:\n  - ${formattedIssues.join('\n  - ')}`,
          component: 'config/ConfigLoader',
          operation: 'load',
          retryable: false,
          details: {
            configFilePath,
            issues: result.error.issues.map((i) => ({
              path: i.path.join('.'),
              code: i.code,
              message: i.message,
            })),
          },
        }),
      );
    }

    return ok(deepFreeze(result.data));
  }
}
