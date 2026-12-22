import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ConfigLoader,
  computeConfigHash,
  loadDotEnv,
  maskSecretValue,
} from '../../src/config/ConfigLoader.js';
import { DEFAULT_CONFIG } from '../../src/config/defaults.js';
import type { NightGuardConfig } from '../../src/contracts/config.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('F06 & F89 — ConfigLoader', () => {
  const loader = new ConfigLoader();

  it('parses a valid config and populates documented defaults for omitted optional keys', () => {
    const dir = createTempDir('ng-cfg-valid-');
    writeFileSync(
      join(dir, 'nightguard.config.json'),
      JSON.stringify({ repository: { path: '../target-repo' } }),
      'utf8',
    );

    const res = loader.load({ cwd: dir, env: {}, loadDotEnv: false });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.value.repository.path).toBe('../target-repo');
    expect(res.value.repository.exclude).toEqual(DEFAULT_CONFIG.repository.exclude);
    expect(res.value.repository.protectedPaths).toEqual(DEFAULT_CONFIG.repository.protectedPaths);
    expect(res.value.limits).toEqual(DEFAULT_CONFIG.limits);
    expect(res.value.workflows).toEqual(DEFAULT_CONFIG.workflows);
    expect(Object.isFrozen(res.value)).toBe(true);
    expect(Object.isFrozen(res.value.limits)).toBe(true);
  });

  it('returns CONFIG_MISSING when config file does not exist', () => {
    const dir = createTempDir('ng-cfg-missing-');
    const res = loader.load({ cwd: dir, env: {}, loadDotEnv: false });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('CONFIG_MISSING');
  });

  it('returns CONFIG_INVALID on malformed JSON', () => {
    const dir = createTempDir('ng-cfg-malformed-');
    writeFileSync(join(dir, 'nightguard.config.json'), '{ invalid json', 'utf8');
    const res = loader.load({ cwd: dir, env: {}, loadDotEnv: false });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('CONFIG_INVALID');
  });

  it('rejects wrong types, unknown keys, and unsafe keys with JSON path in message', () => {
    const dir = createTempDir('ng-cfg-invalid-');

    // Wrong type
    writeFileSync(
      join(dir, 'nightguard.config.json'),
      JSON.stringify({ limits: { maxConcurrentTasks: 'two' } }),
      'utf8',
    );
    const wrongType = loader.load({ cwd: dir, env: {}, loadDotEnv: false });
    expect(wrongType.ok).toBe(false);
    if (!wrongType.ok) {
      expect(wrongType.error.code).toBe('CONFIG_INVALID');
      expect(wrongType.error.message).toContain('limits.maxConcurrentTasks');
    }

    // Unsafe / unknown key
    writeFileSync(
      join(dir, 'nightguard.config.json'),
      JSON.stringify({ repository: { path: '.', allowPushToDefaultBranch: true } }),
      'utf8',
    );
    const unsafeKey = loader.load({ cwd: dir, env: {}, loadDotEnv: false });
    expect(unsafeKey.ok).toBe(false);
    if (!unsafeKey.ok) {
      expect(unsafeKey.error.code).toBe('CONFIG_INVALID');
      expect(unsafeKey.error.message).toContain('allowPushToDefaultBranch');
    }

    // Forbidden auto-approve-ask
    writeFileSync(
      join(dir, 'nightguard.config.json'),
      JSON.stringify({ tirion: { permissionMode: 'auto-approve-ask' } }),
      'utf8',
    );
    const forbiddenPerm = loader.load({ cwd: dir, env: {}, loadDotEnv: false });
    expect(forbiddenPerm.ok).toBe(false);
    if (!forbiddenPerm.ok) {
      expect(forbiddenPerm.error.code).toBe('CONFIG_INVALID');
      expect(forbiddenPerm.error.message).toContain('tirion.permissionMode');
    }

    // Shell metacharacters in buildCommand
    writeFileSync(
      join(dir, 'nightguard.config.json'),
      JSON.stringify({ verification: { buildCommand: 'npm run build && rm -rf /' } }),
      'utf8',
    );
    const shellMeta = loader.load({ cwd: dir, env: {}, loadDotEnv: false });
    expect(shellMeta.ok).toBe(false);
    if (!shellMeta.ok) {
      expect(shellMeta.error.code).toBe('CONFIG_INVALID');
      expect(shellMeta.error.message).toContain('verification.buildCommand');
    }

    writeFileSync(join(dir, 'nightguard.config.json'), JSON.stringify({ flaky: { maxReruns: 21 } }), 'utf8');
    const flakyCap = loader.load({ cwd: dir, env: {}, loadDotEnv: false });
    expect(flakyCap.ok).toBe(false);
    if (!flakyCap.ok) {
      expect(flakyCap.error.code).toBe('CONFIG_INVALID');
      expect(flakyCap.error.message).toContain('flaky.maxReruns');
    }
  });

  it('rejects secret values inside config file with CONFIG_SECRET_IN_FILE', () => {
    const dir = createTempDir('ng-cfg-secret-');
    writeFileSync(
      join(dir, 'nightguard.config.json'),
      JSON.stringify({
        repository: { path: '.' },
        sonar: { projectKey: 'ghp_1234567890abcdefghijklmnop' },
      }),
      'utf8',
    );

    const res = loader.load({ cwd: dir, env: {}, loadDotEnv: false });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('CONFIG_SECRET_IN_FILE');
    expect(res.error.message).toContain('sonar.projectKey');
  });

  it('applies precedence CLI > env > file > defaults', () => {
    const dir = createTempDir('ng-cfg-prec-');
    writeFileSync(
      join(dir, 'nightguard.config.json'),
      JSON.stringify({
        logging: { level: 'warn', runsDir: 'file-runs' },
        omega: { model: 'openai:file-model' },
      }),
      'utf8',
    );

    const res = loader.load({
      cwd: dir,
      env: {
        NIGHTGUARD_LOG_LEVEL: 'error',
        NIGHTGUARD_RUNS_DIR: 'env-runs',
        OMEGA_MODEL: 'anthropic:claude-env',
      },
      cli: {
        logLevel: 'debug',
      },
      loadDotEnv: false,
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.logging.level).toBe('debug'); // CLI wins over env & file
    expect(res.value.logging.runsDir).toBe('env-runs'); // env wins over file
    expect(res.value.omega.model).toBe('anthropic:claude-env'); // env wins over file
    expect(res.value.limits.maxTasksPerRun).toBe(DEFAULT_CONFIG.limits.maxTasksPerRun); // default
  });

  it('masks secrets as prefix_****last4', () => {
    expect(maskSecretValue('ghp_1234567890abcdef')).toBe('ghp_****cdef');
    expect(maskSecretValue('sk-abcdefghijklmnopqrstuvwxyz')).toBe('sk-****wxyz');
    expect(maskSecretValue('short')).toBe('****');
    expect(maskSecretValue(undefined)).toBeNull();
  });

  it('the configuration hash covers nested values and not the order of the keys', () => {
    const base = structuredClone(DEFAULT_CONFIG) as NightGuardConfig;
    const changed = { ...base, limits: { ...base.limits, maxAttempts: base.limits.maxAttempts + 1 } };
    const reordered = Object.fromEntries(Object.entries(base).reverse()) as unknown as NightGuardConfig;
    expect(computeConfigHash(changed)).not.toBe(computeConfigHash(base));
    expect(computeConfigHash(reordered)).toBe(computeConfigHash(base));
  });

  it('.env fills in what the environment lacks and overrides nothing', () => {
    const dir = createTempDir('ng-cfg-env-');
    writeFileSync(join(dir, '.env'), 'NG_TEST_A=file\nNG_TEST_B=file\n', 'utf8');
    process.env.NG_TEST_A = 'shell';
    try {
      loadDotEnv(dir);
      expect([process.env.NG_TEST_A, process.env.NG_TEST_B]).toEqual(['shell', 'file']);
    } finally {
      delete process.env.NG_TEST_A;
      delete process.env.NG_TEST_B;
    }
  });
});
