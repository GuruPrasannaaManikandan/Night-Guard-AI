import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, join, relative } from 'node:path';
import fg from 'fast-glob';
import ignore, { type Ignore } from 'ignore';
import {
  makeError,
  type EventBus,
  type ManifestKind,
  type NightGuardError,
  type RepositoryContext,
  type RunId,
  type ScanResult,
} from '../contracts/index.js';

export interface ScanOptions {
  exclude: string[];
  maxFiles?: number;
  runId?: RunId;
}

export interface RepositoryScanner {
  scan(ctx: RepositoryContext, opts: ScanOptions): Promise<ScanResult>;
}

const DEFAULT_SCAN_EXCLUDES = [
  '.git',
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.nightguard',
];

const MANIFEST_MAP: Record<string, ManifestKind> = {
  'package.json': 'npm',
  'pom.xml': 'maven',
  'build.gradle': 'gradle',
  'build.gradle.kts': 'gradle',
  'pyproject.toml': 'python',
  'requirements.txt': 'python',
  'setup.py': 'python',
  'go.mod': 'go',
  'sonar-project.properties': 'sonar',
  'tsconfig.json': 'other',
  'cargo.toml': 'other',
};

const EXTENSION_LANGUAGES: Record<string, string> = {
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.py': 'python',
  '.java': 'java',
  '.kt': 'kotlin',
  '.go': 'go',
  '.rs': 'rust',
  '.rb': 'ruby',
  '.cs': 'csharp',
  '.cpp': 'cpp',
  '.c': 'c',
  '.h': 'c',
  '.json': 'json',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.md': 'markdown',
  '.html': 'html',
  '.css': 'css',
  '.sh': 'shell',
};

function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

function buildIgnoreMatcher(rootPath: string, customExcludes: string[], warnings: NightGuardError[]): Ignore {
  const ig = ignore();
  for (const ex of [...DEFAULT_SCAN_EXCLUDES, ...customExcludes]) {
    if (ex && ex.trim().length > 0) {
      ig.add(ex.trim());
    }
  }

  const gitignorePath = join(rootPath, '.gitignore');
  if (existsSync(gitignorePath)) {
    try {
      const content = readFileSync(gitignorePath, 'utf8');
      ig.add(content);
    } catch (e) {
      warnings.push(
        makeError({
          code: 'SCAN_UNREADABLE',
          category: 'permission',
          message: `Could not read .gitignore: ${e instanceof Error ? e.message : String(e)}`,
          component: 'repository/RepositoryScanner',
          operation: 'scan',
          retryable: false,
          details: { path: '.gitignore' },
        }),
      );
    }
  }

  return ig;
}

function findUnreadableDirs(
  rootPath: string,
  ig: Ignore,
  warnings: NightGuardError[],
  unreadableRelDirs: string[],
  currentDir: string = rootPath,
): void {
  let entries;
  try {
    entries = readdirSync(currentDir, { withFileTypes: true });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    const rel = toPosix(relative(rootPath, currentDir)) || '.';
    unreadableRelDirs.push(rel);
    warnings.push(
      makeError({
        code: 'SCAN_UNREADABLE',
        category: 'permission',
        message: `Unreadable directory skipped during repository scan: ${rel} (${code ?? 'EACCES'})`,
        component: 'repository/RepositoryScanner',
        operation: 'scan',
        retryable: false,
        details: { path: rel, errno: code },
      }),
    );
    return;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const full = join(currentDir, entry.name);
    const rel = toPosix(relative(rootPath, full));
    if (ig.ignores(`${rel}/`) || ig.ignores(rel)) {
      continue;
    }
    findUnreadableDirs(rootPath, ig, warnings, unreadableRelDirs, full);
  }
}

function detectPackageJsonCommands(rootPath: string): { build?: string; test?: string } {
  const pkgPath = join(rootPath, 'package.json');
  if (!existsSync(pkgPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      scripts?: Record<string, string>;
    };
    const detected: { build?: string; test?: string } = {};
    if (parsed.scripts && typeof parsed.scripts['build'] === 'string' && parsed.scripts['build'].trim()) {
      detected.build = 'npm run build';
    }
    if (parsed.scripts && typeof parsed.scripts['test'] === 'string' && parsed.scripts['test'].trim()) {
      detected.test = 'npm test';
    }
    return detected;
  } catch {
    return {};
  }
}

function inferProjectTypes(
  manifests: { path: string; kind: ManifestKind }[],
  files: { path: string; language?: string }[],
): string[] {
  const types = new Set<string>();

  for (const m of manifests) {
    const base = basename(m.path).toLowerCase();
    if (m.kind === 'npm') types.add('node');
    if (base === 'tsconfig.json') types.add('typescript');
    if (m.kind === 'maven' || m.kind === 'gradle') types.add('java');
    if (m.kind === 'python') types.add('python');
    if (m.kind === 'go') types.add('go');
    if (base === 'cargo.toml') types.add('rust');
  }

  for (const f of files) {
    if (f.language === 'typescript') types.add('typescript');
    if (f.language === 'python') types.add('python');
    if (f.language === 'go') types.add('go');
    if (f.language === 'java') types.add('java');
  }

  return Array.from(types).sort();
}

export class DefaultRepositoryScanner implements RepositoryScanner {
  private readonly eventBus?: EventBus;

  constructor(opts?: { eventBus?: EventBus }) {
    this.eventBus = opts?.eventBus;
  }

  async scan(ctx: RepositoryContext, opts: ScanOptions): Promise<ScanResult> {
    const warnings: NightGuardError[] = [];
    const ig = buildIgnoreMatcher(ctx.rootPath, opts.exclude ?? [], warnings);
    const unreadableRelDirs: string[] = [];

    findUnreadableDirs(ctx.rootPath, ig, warnings, unreadableRelDirs);

    const fgIgnore = [
      ...DEFAULT_SCAN_EXCLUDES.map((d) => `**/${d}/**`),
      ...(opts.exclude ?? []).map((e) => (e.includes('*') ? e : `**/${e}/**`)),
      ...unreadableRelDirs.map((d) => (d === '.' ? '**/*' : `${d}/**`)),
    ];

    let rawEntries: string[] = [];
    try {
      rawEntries = await fg('**/*', {
        cwd: ctx.rootPath,
        dot: true,
        onlyFiles: true,
        followSymbolicLinks: false,
        suppressErrors: true,
        ignore: fgIgnore,
      });
    } catch (e) {
      warnings.push(
        makeError({
          code: 'SCAN_UNREADABLE',
          category: 'permission',
          message: `Scan encountered filesystem error: ${e instanceof Error ? e.message : String(e)}`,
          component: 'repository/RepositoryScanner',
          operation: 'scan',
          retryable: false,
        }),
      );
    }

    const filtered = rawEntries
      .map(toPosix)
      .filter((rel) => !ig.ignores(rel))
      .sort();

    let truncated = false;
    let selected = filtered;
    if (opts.maxFiles !== undefined && filtered.length > opts.maxFiles) {
      selected = filtered.slice(0, opts.maxFiles);
      truncated = true;
    }

    const files: ScanResult['files'] = [];
    const manifests: ScanResult['manifests'] = [];

    for (const relPath of selected) {
      const fullPath = join(ctx.rootPath, relPath);
      let sizeBytes = 0;
      try {
        sizeBytes = statSync(fullPath).size;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        warnings.push(
          makeError({
            code: 'SCAN_UNREADABLE',
            category: 'permission',
            message: `Could not stat file ${relPath}: ${code ?? 'unknown'}`,
            component: 'repository/RepositoryScanner',
            operation: 'scan',
            retryable: false,
            details: { path: relPath, errno: code },
          }),
        );
        continue;
      }

      const ext = extname(relPath).toLowerCase();
      const language = EXTENSION_LANGUAGES[ext];
      files.push({
        path: relPath,
        sizeBytes,
        ...(language ? { language } : {}),
      });

      const base = basename(relPath).toLowerCase();
      const manifestKind = MANIFEST_MAP[base];
      if (manifestKind) {
        manifests.push({ path: relPath, kind: manifestKind });
      }
    }

    const detectedCommands = detectPackageJsonCommands(ctx.rootPath);
    const projectTypes = inferProjectTypes(manifests, files);

    const result: ScanResult = {
      rootPath: ctx.rootPath,
      scannedAt: new Date().toISOString(),
      files,
      manifests,
      projectTypes,
      detectedCommands,
      warnings,
      truncated,
    };

    if (this.eventBus && opts.runId) {
      await this.eventBus.emit({
        runId: opts.runId,
        type: 'scan.completed',
        status: 'succeeded',
        data: {
          files: files.length,
          manifests: manifests.length,
          warnings: warnings.length,
        },
      });
    }

    return result;
  }
}
