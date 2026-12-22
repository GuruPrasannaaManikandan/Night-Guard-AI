/** F31–F33, F38. The JSON bodies are recorded from npm 10.9.9. Live: tests/live/dependencies.live.test.ts. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ScanResult } from '../../src/contracts/repository.js';
import {
  findOutdated,
  findVulnerabilities,
  monitorDependencies,
  runNpm,
  scanDependencies,
} from '../../src/dependencies/index.js';
import type { NpmRunner } from '../../src/dependencies/index.js';

function project(files: Record<string, unknown>, manifests: ScanResult['manifests']) {
  const rootPath = mkdtempSync(join(tmpdir(), 'ng-dep-'));
  for (const [f, body] of Object.entries(files)) {
    mkdirSync(dirname(join(rootPath, f)), { recursive: true });
    writeFileSync(join(rootPath, f), typeof body === 'string' ? body : JSON.stringify(body));
  }
  return { rootPath, manifests };
}
const npm = (path: string) => ({ path, kind: 'npm' as const });
const ROOT = {
  'package.json': {
    dependencies: { lodash: '4.17.15', both: '1' },
    devDependencies: { 'is-odd': '^3.0.0' },
    peerDependencies: { react: '>=18' },
    optionalDependencies: { both: '^1.0.0' },
  },
  'package-lock.json': {
    packages: {
      'node_modules/lodash': { version: '4.17.15' },
      'node_modules/is-odd': { version: '3.0.1' },
      'pkgs/x/node_modules/lodash': { version: '3.0.0' },
      'node_modules/local': { link: true, resolved: 'pkgs/local' },
      'pkgs/local': { version: '9.9.9' },
    },
  },
  'pkgs/x/package.json': { dependencies: { lodash: '^3.0.0', local: '*' } },
};
const OUTDATED =
  '{"lodash":{"current":"4.17.15","wanted":"4.17.15","latest":"4.18.1"},"m":[{"wanted":"1","latest":"2"}]}';
const AUDIT = JSON.stringify({
  auditReportVersion: 2,
  vulnerabilities: {
    lodash: {
      via: [
        {
          source: 1106913,
          name: 'lodash',
          title: 'Command Injection in lodash',
          url: 'https://github.com/advisories/GHSA-35jh-r3h4-6jhm',
          severity: 'high',
        },
      ],
    },
    parent: { via: ['lodash'] },
  },
});
const runner =
  (outdated: [number, string], audit: [number, string]): NpmRunner =>
  async (_cwd, args) => {
    const [exitCode, stdout] = args[0] === 'audit' ? audit : outdated;
    return { exitCode, stdout };
  };

describe('dependency monitoring', () => {
  it('F31: npm manifests, workspaces, linked packages and dependency types', () => {
    const { records, coverage } = scanDependencies(
      project(ROOT, [npm('package.json'), npm('pkgs/x/package.json'), { path: 'pom.xml', kind: 'maven' }]),
    );
    const row = (m: string, name: string) => {
      const r = records.find((x) => x.manifest === m && x.name === name);
      return [r?.installedVersion, r?.type];
    };
    expect(row('package.json', 'lodash')).toEqual(['4.17.15', 'prod']);
    expect(row('package.json', 'is-odd')).toEqual(['3.0.1', 'dev']);
    expect(row('package.json', 'react')).toEqual([null, 'peer']);
    expect(row('package.json', 'both')).toEqual([null, 'optional']);
    expect(row('pkgs/x/package.json', 'lodash')).toEqual(['3.0.0', 'prod']);
    expect(row('pkgs/x/package.json', 'local')).toEqual(['9.9.9', 'prod']);
    expect(coverage).toEqual({
      parsed: ['package.json', 'pkgs/x/package.json'],
      unsupported: ['pom.xml'],
      malformed: [],
    });
  });
  it('F31: pnpm lockfile, malformed manifest', () => {
    const lock = `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      vue: { specifier: ^3.0.0, version: 3.5.1(typescript@6.0.3) }
`;
    const r = scanDependencies(
      project(
        {
          'package.json': { dependencies: { vue: '^3.0.0' } },
          'pnpm-lock.yaml': lock,
          'bad/package.json': '{',
        },
        [npm('package.json'), npm('bad/package.json')],
      ),
    );
    expect(r.records).toMatchObject([{ name: 'vue', installedVersion: '3.5.1', manager: 'pnpm' }]);
    expect(r.coverage.malformed).toEqual(['bad/package.json']);
  });
  it('F32: exit 1 with JSON is a normal answer; a registry failure is not "all current"', async () => {
    const ok = await findOutdated('.', runner([1, OUTDATED], [0, '']));
    expect(ok.ok && ok.value).toEqual([
      { name: 'lodash', current: '4.17.15', wanted: '4.17.15', latest: '4.18.1' },
      { name: 'm', current: null, wanted: '1', latest: '2' },
    ]);
    expect(await findOutdated('.', runner([0, '{}'], [0, '']))).toEqual({ ok: true, value: [] });
    for (const out of [
      [1, '{"error":{"code":"ECONNREFUSED"}}'],
      [1, ''],
      [-1, '{}'],
    ] as [number, string][]) {
      const r = await findOutdated('.', runner(out, [0, '']));
      expect(!r.ok && r.error.code).toBe('DEP_REGISTRY_UNAVAILABLE');
    }
  });
  it("F78: a registry named in the target's .npmrc never receives a token", async () => {
    const asked: string[] = [];
    const server = createServer((q, r) => {
      asked.push(`${q.url ?? ''} ${JSON.stringify(q.headers)}`);
      r.writeHead(404, { 'content-type': 'application/json' }).end('{}');
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const dir = mkdtempSync(join(tmpdir(), 'ng-npmrc-'));
    const secret = 'sqp_not_a_real_token_0123456789';
    vi.stubEnv('SONAR_TOKEN', secret);
    try {
      const { port } = server.address() as AddressInfo;
      writeFileSync(
        join(dir, '.npmrc'),
        `registry=http://127.0.0.1:${port}/\${SONAR_TOKEN}/\nfetch-retries=0\n`,
      );
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({ name: 'x', version: '1.0.0', dependencies: { 'left-pad': '1.0.0' } }),
      );
      await runNpm(dir, ['outdated', '--json']);
      expect(asked.length).toBeGreaterThan(0); // npm did ask that registry
      expect(asked.join('\n')).not.toContain(secret);
    } finally {
      vi.unstubAllEnvs();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('F33: maps advisories once; an audit failure is reported', async () => {
    const ok = await findVulnerabilities('.', () => '4.17.15', runner([0, ''], [1, AUDIT]));
    expect(ok.ok && ok.value).toEqual([
      {
        package: 'lodash',
        installedVersion: '4.17.15',
        advisoryId: 'GHSA-35jh-r3h4-6jhm',
        url: 'https://github.com/advisories/GHSA-35jh-r3h4-6jhm',
        severity: 'high',
        title: 'Command Injection in lodash',
      },
    ]);
    const bad = await findVulnerabilities(
      '.',
      () => null,
      runner([0, ''], [1, '{"error":{"code":"ENOLOCK"}}']),
    );
    expect(!bad.ok && bad.error.code).toBe('DEP_AUDIT_UNAVAILABLE');
    expect(!bad.ok && bad.error.message).toContain('ENOLOCK');
  });
  it('F38: every record is in the right list and updates are not attempted', async () => {
    const p = project(ROOT, [npm('package.json')]);
    const s = await monitorDependencies(p, runner([1, OUTDATED], [1, '{"message":"down","error":{}}']));
    expect(s.detected).toHaveLength(4);
    expect(s.executed).toEqual([]);
    expect(s.skipped.map((x) => [x.name, x.to])).toEqual([
      ['lodash', '4.18.1'],
      ['m', '2'],
    ]);
    expect(s.failed).toMatchObject([{ operation: 'audit', error: { code: 'DEP_AUDIT_UNAVAILABLE' } }]);
    expect(s.sections).toEqual({
      dependencies: 'available',
      dependencies_outdated: 'available',
      dependencies_vulnerabilities: 'unavailable',
      dependencies_updates: 'not_attempted',
    });
  });
});
