/** F31: declared and locked dependencies from package.json with package-lock.json or pnpm-lock.yaml. */
import { existsSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import type { ScanResult } from '../contracts/repository.js';
import type { DependencyCoverage, DependencyRecord, DependencyType } from './types.js';

const Ranges = z.record(z.string(), z.string()).optional();
const Manifest = z.looseObject({
  dependencies: Ranges,
  devDependencies: Ranges,
  peerDependencies: Ranges,
  optionalDependencies: Ranges,
});
const NpmLock = z.looseObject({
  packages: z
    .record(
      z.string(),
      z.looseObject({
        version: z.string().optional(),
        resolved: z.string().optional(),
        link: z.boolean().optional(),
      }),
    )
    .optional(),
  dependencies: z.record(z.string(), z.looseObject({ version: z.string().optional() })).optional(),
});
const PnpmDeps = z.record(z.string(), z.looseObject({ version: z.string() })).optional();
const PnpmLock = z.looseObject({
  importers: z.record(
    z.string(),
    z.looseObject({ dependencies: PnpmDeps, devDependencies: PnpmDeps, optionalDependencies: PnpmDeps }),
  ),
});

type Lookup = (dir: string, name: string) => string | null;

export function scanDependencies(scan: Pick<ScanResult, 'rootPath' | 'manifests'>): {
  records: DependencyRecord[];
  coverage: DependencyCoverage;
} {
  const records: DependencyRecord[] = [];
  const coverage: DependencyCoverage = { parsed: [], unsupported: [], malformed: [] };
  const note = (list: string[], path: string) => {
    if (!list.includes(path)) list.push(path);
  };
  for (const m of scan.manifests) {
    if (m.kind === 'sonar' || m.kind === 'other') continue; // not dependency manifests
    if (m.kind !== 'npm') {
      note(coverage.unsupported, m.path);
      continue;
    }
    const pkg = read(join(scan.rootPath, m.path), Manifest, JSON.parse);
    if (!pkg) {
      note(coverage.malformed, m.path);
      continue;
    }
    note(coverage.parsed, m.path);
    const dir = posix.dirname(m.path);
    const { manager, lookup } = findLock(scan.rootPath, dir, coverage, note);
    // optionalDependencies override dependencies, as npm does; a peer that is also a dev dependency stays dev.
    const byName = new Map<string, { range: string; type: DependencyType }>();
    const groups: [DependencyType, Record<string, string> | undefined][] = [
      ['peer', pkg.peerDependencies],
      ['dev', pkg.devDependencies],
      ['prod', pkg.dependencies],
      ['optional', pkg.optionalDependencies],
    ];
    for (const [type, ranges] of groups)
      for (const [name, range] of Object.entries(ranges ?? {})) byName.set(name, { range, type });
    for (const [name, { range, type }] of byName) {
      records.push({
        name,
        installedVersion: lookup(dir, name),
        declaredRange: range,
        manager,
        type,
        manifest: m.path,
      });
    }
  }
  return { records, coverage };
}

/** The nearest lockfile at or above the manifest (workspaces keep one at the root). */
function findLock(
  root: string,
  dir: string,
  coverage: DependencyCoverage,
  note: (list: string[], path: string) => void,
): { manager: 'npm' | 'pnpm'; lookup: Lookup } {
  for (let at = dir; ; at = posix.dirname(at)) {
    const rel = (from: string) => posix.relative(at, from) || '.';
    const pnpm = posix.join(at, 'pnpm-lock.yaml');
    if (existsSync(join(root, pnpm))) {
      const lock = read(join(root, pnpm), PnpmLock, (s) => parseYaml(s) as unknown);
      if (!lock) note(coverage.malformed, pnpm);
      return {
        manager: 'pnpm',
        lookup: (from, name) => {
          const i = lock?.importers[rel(from)];
          const v =
            (i?.dependencies ?? {})[name] ??
            (i?.devDependencies ?? {})[name] ??
            (i?.optionalDependencies ?? {})[name];
          return v ? v.version.replace(/\(.*$/, '') : null; // drop the peer suffix: 1.0.0(react@18.0.0)
        },
      };
    }
    const npm = posix.join(at, 'package-lock.json');
    if (existsSync(join(root, npm))) {
      const lock = read(join(root, npm), NpmLock, JSON.parse);
      if (!lock) note(coverage.malformed, npm);
      return {
        manager: 'npm',
        lookup: (from, name) => {
          const own = rel(from);
          const entry =
            lock?.packages?.[`${own}/node_modules/${name}`] ?? lock?.packages?.[`node_modules/${name}`];
          const linked = entry?.link && entry.resolved ? lock?.packages?.[entry.resolved] : undefined;
          return linked?.version ?? entry?.version ?? lock?.dependencies?.[name]?.version ?? null;
        },
      };
    }
    if (existsSync(join(root, at, 'yarn.lock'))) note(coverage.unsupported, posix.join(at, 'yarn.lock'));
    if (at === '.' || at === '/') return { manager: 'npm', lookup: () => null };
  }
}

function read<S extends z.ZodType>(
  path: string,
  schema: S,
  parse: (s: string) => unknown,
): z.infer<S> | undefined {
  try {
    return schema.parse(parse(readFileSync(path, 'utf8')));
  } catch {
    return undefined;
  }
}
