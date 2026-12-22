import { chmodSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { RepositoryContext } from '../../src/contracts/index.js';
import { DefaultRepositoryScanner } from '../../src/repository/RepositoryScanner.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    const restricted = join(dir, 'restricted');
    if (existsSync(restricted)) {
      chmodSync(restricted, 0o755);
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('F03 — RepositoryScanner', () => {
  it('scans files and manifests, respects default + custom excludes and .gitignore, detects commands', async () => {
    const root = createTempDir('ng-f03-scan-');

    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, '.git'), { recursive: true });
    mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true });
    mkdirSync(join(root, 'dist'), { recursive: true });
    mkdirSync(join(root, 'build'), { recursive: true });
    mkdirSync(join(root, 'coverage'), { recursive: true });
    mkdirSync(join(root, 'vendor'), { recursive: true });

    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'fixture', scripts: { build: 'tsc', test: 'vitest run' } }),
      'utf8',
    );
    writeFileSync(join(root, 'tsconfig.json'), '{}', 'utf8');
    writeFileSync(join(root, 'sonar-project.properties'), 'sonar.projectKey=demo\n', 'utf8');
    writeFileSync(join(root, '.gitignore'), 'ignored.tmp\n', 'utf8');
    writeFileSync(join(root, 'ignored.tmp'), 'should be excluded', 'utf8');
    writeFileSync(join(root, 'src', 'index.ts'), 'export const x = 1;\n', 'utf8');
    writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    writeFileSync(join(root, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n', 'utf8');
    writeFileSync(join(root, 'dist', 'index.js'), 'export const x = 1;\n', 'utf8');
    writeFileSync(join(root, 'build', 'out.js'), '', 'utf8');
    writeFileSync(join(root, 'coverage', 'lcov.info'), '', 'utf8');
    writeFileSync(join(root, 'vendor', 'lib.ts'), 'export const v = 2;\n', 'utf8');

    const ctx: RepositoryContext = {
      repositoryId: 'abcdef123456',
      rootPath: root,
      gitDir: join(root, '.git'),
      remotes: [],
      connectedAt: new Date().toISOString(),
    };

    const scanner = new DefaultRepositoryScanner();
    const result = await scanner.scan(ctx, { exclude: ['vendor'] });

    const paths = result.files.map((f) => f.path);
    expect(paths).toContain('src/index.ts');
    expect(paths).toContain('package.json');
    expect(paths).toContain('tsconfig.json');
    expect(paths).toContain('sonar-project.properties');

    // Excluded paths must never appear
    for (const forbiddenPrefix of ['.git/', 'node_modules/', 'dist/', 'build/', 'coverage/', 'vendor/']) {
      expect(paths.some((p) => p.startsWith(forbiddenPrefix))).toBe(false);
    }
    expect(paths).not.toContain('ignored.tmp');

    expect(result.manifests).toEqual(
      expect.arrayContaining([
        { path: 'package.json', kind: 'npm' },
        { path: 'tsconfig.json', kind: 'other' },
        { path: 'sonar-project.properties', kind: 'sonar' },
      ]),
    );
    expect(result.projectTypes).toEqual(expect.arrayContaining(['node', 'typescript']));
    expect(result.detectedCommands).toEqual({
      build: 'npm run build',
      test: 'npm test',
    });
    expect(result.truncated).toBe(false);
    expect(result.warnings).toHaveLength(0);
  });

  it('detects pnpm build/test commands when pnpm-lock.yaml or packageManager=pnpm is present', async () => {
    const root = createTempDir('ng-f03-pnpm-');
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'pnpm-fixture',
        packageManager: 'pnpm@10.34.10',
        scripts: { build: 'tsc', test: 'vitest run' },
      }),
      'utf8',
    );
    writeFileSync(join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf8');

    const ctx: RepositoryContext = {
      repositoryId: '123456abcdef',
      rootPath: root,
      gitDir: join(root, '.git'),
      remotes: [],
      connectedAt: new Date().toISOString(),
    };

    const scanner = new DefaultRepositoryScanner();
    const res = await scanner.scan(ctx, { exclude: [] });
    expect(res.detectedCommands).toEqual({
      build: 'pnpm run build',
      test: 'pnpm test',
    });
  });

  it('truncates when maxFiles is exceeded', async () => {
    const root = createTempDir('ng-f03-trunc-');
    writeFileSync(join(root, 'a.ts'), '1', 'utf8');
    writeFileSync(join(root, 'b.ts'), '2', 'utf8');
    writeFileSync(join(root, 'c.ts'), '3', 'utf8');

    const ctx: RepositoryContext = {
      repositoryId: '123456abcdef',
      rootPath: root,
      gitDir: join(root, '.git'),
      remotes: [],
      connectedAt: new Date().toISOString(),
    };

    const scanner = new DefaultRepositoryScanner();
    const res = await scanner.scan(ctx, { exclude: [], maxFiles: 2 });
    expect(res.truncated).toBe(true);
    expect(res.files).toHaveLength(2);
  });

  it('records SCAN_UNREADABLE warning without throwing on unreadable directories (POSIX)', async () => {
    if (process.platform === 'win32') {
      // chmod 000 does not deny owner read on Windows NTFS (documented in F03 spec)
      return;
    }

    const root = createTempDir('ng-f03-eacces-');
    const restricted = join(root, 'restricted');
    mkdirSync(restricted);
    writeFileSync(join(restricted, 'secret.txt'), 'nope', 'utf8');
    writeFileSync(join(root, 'ok.ts'), 'export const ok = true;\n', 'utf8');
    chmodSync(restricted, 0o000);

    const ctx: RepositoryContext = {
      repositoryId: 'abcdef123456',
      rootPath: root,
      gitDir: join(root, '.git'),
      remotes: [],
      connectedAt: new Date().toISOString(),
    };

    const scanner = new DefaultRepositoryScanner();
    const res = await scanner.scan(ctx, { exclude: [] });

    expect(res.files.map((f) => f.path)).toContain('ok.ts');
    expect(res.warnings.some((w) => w.code === 'SCAN_UNREADABLE')).toBe(true);
  });
});
