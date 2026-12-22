/** F32 `npm outdated --json` and F33 `npm audit --json`. Both exit 1 when they have findings. */
import { execFile } from 'node:child_process';
import { z } from 'zod';
import type { Result } from '../contracts/common.js';
import { fail, makeError, ok } from '../core/errors.js';
import { minimalEnv } from '../verification/CommandRunner.js';
import type { OutdatedRecord, VulnerabilityFinding } from './types.js';

const C = 'dependencies/npm';
export type NpmRunner = (cwd: string, args: string[]) => Promise<{ exitCode: number; stdout: string }>;

export const runNpm: NpmRunner = (cwd, args) =>
  new Promise((done) => {
    // npm is a .cmd file on Windows, which needs cmd.exe. `args` are fixed strings, never user input.
    const [cmd, argv] =
      process.platform === 'win32' ? ['cmd.exe', ['/d', '/s', '/c', 'npm', ...args]] : ['npm', args];
    execFile(
      cmd as string,
      argv as string[],
      // The target's own .npmrc may name any registry and put ${VARIABLES} in its address: npm gets no tokens.
      { cwd, env: minimalEnv(), timeout: 120_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true },
      (err, stdout) => done({ exitCode: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout }),
    );
  });

const Failure = z.looseObject({ error: z.looseObject({ code: z.string().optional() }) });
const Entry = z.looseObject({ current: z.string().optional(), wanted: z.string(), latest: z.string() });
const Outdated = z.record(z.string(), z.union([Entry, z.array(Entry)]));
const Advisory = z.looseObject({
  source: z.union([z.number(), z.string()]),
  name: z.string(),
  title: z.string().optional(),
  url: z.string().optional(),
  severity: z.string(),
});
const Audit = z.looseObject({
  auditReportVersion: z.literal(2),
  vulnerabilities: z.record(z.string(), z.looseObject({ via: z.array(z.union([z.string(), Advisory])) })),
});

const json = (s: string): unknown => {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
};

export async function findOutdated(cwd: string, npm: NpmRunner = runNpm): Promise<Result<OutdatedRecord[]>> {
  const r = await npm(cwd, ['outdated', '--json']);
  const body = json(r.stdout);
  const parsed = Outdated.safeParse(body);
  if (!parsed.success || r.exitCode > 1 || r.exitCode < 0) {
    return fail(
      makeError(
        'DEP_REGISTRY_UNAVAILABLE',
        `npm outdated failed (${reason(body, r.exitCode)})`,
        C,
        'outdated',
      ),
    );
  }
  return ok(
    Object.entries(parsed.data).flatMap(([name, v]) =>
      (Array.isArray(v) ? v : [v]).map((e) => ({
        name,
        current: e.current ?? null,
        wanted: e.wanted,
        latest: e.latest,
      })),
    ),
  );
}

export async function findVulnerabilities(
  cwd: string,
  installed: (name: string) => string | null,
  npm: NpmRunner = runNpm,
): Promise<Result<VulnerabilityFinding[]>> {
  const r = await npm(cwd, ['audit', '--json']);
  const body = json(r.stdout);
  const parsed = Audit.safeParse(body);
  if (!parsed.success) {
    return fail(
      makeError('DEP_AUDIT_UNAVAILABLE', `npm audit failed (${reason(body, r.exitCode)})`, C, 'audit'),
    );
  }
  const found = new Map<string, VulnerabilityFinding>();
  for (const { via } of Object.values(parsed.data.vulnerabilities)) {
    for (const a of via) {
      if (typeof a === 'string') continue; // points at another entry, which carries the advisory itself
      const advisoryId = /GHSA(?:-[a-z0-9]{4}){3}/i.exec(a.url ?? '')?.[0] ?? String(a.source);
      found.set(`${a.name}|${advisoryId}`, {
        package: a.name,
        installedVersion: installed(a.name),
        advisoryId,
        ...(a.url ? { url: a.url } : {}),
        severity: a.severity,
        ...(a.title ? { title: a.title } : {}),
      });
    }
  }
  return ok([...found.values()]);
}

function reason(body: unknown, exitCode: number): string {
  const f = Failure.safeParse(body);
  return (f.success && f.data.error.code) || `exit ${exitCode}`;
}
