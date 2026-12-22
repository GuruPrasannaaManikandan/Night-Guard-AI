/** F31–F33 live (NG_IT_NPM=1): real npm and registry on a project with an old, vulnerable lodash. */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { monitorDependencies } from '../../src/dependencies/index.js';

const npm = (cwd: string, args: string[]) =>
  execFileSync('npm', args, { cwd, encoding: 'utf8', shell: process.platform === 'win32' });

describe.runIf(process.env.NG_IT_NPM === '1')('npm (live)', () => {
  it('matches npm ls, reports the outdated version and its advisories', async () => {
    const rootPath = mkdtempSync(join(tmpdir(), 'ng-npm-'));
    writeFileSync(
      join(rootPath, 'package.json'),
      JSON.stringify({
        name: 'fx',
        version: '1.0.0',
        dependencies: { lodash: '4.17.15' },
        devDependencies: { 'is-odd': '^3.0.0' },
      }),
    );
    npm(rootPath, ['install', '--ignore-scripts', '--no-audit', '--no-fund']);
    const s = await monitorDependencies({ rootPath, manifests: [{ path: 'package.json', kind: 'npm' }] });
    const ls = JSON.parse(npm(rootPath, ['ls', '--json', '--depth=0'])) as {
      dependencies: Record<string, { version: string }>;
    };
    expect(Object.fromEntries(s.detected.map((d) => [d.name, d.installedVersion]))).toEqual(
      Object.fromEntries(Object.entries(ls.dependencies).map(([k, v]) => [k, v.version])),
    );
    expect(s.failed).toEqual([]);
    expect(s.skipped.find((x) => x.name === 'lodash')).toMatchObject({ from: '4.17.15' });
    expect(s.risks.map((r) => r.advisoryId)).toContain('GHSA-35jh-r3h4-6jhm');
    expect(s.risks.every((r) => r.installedVersion === '4.17.15')).toBe(true);
  }, 120_000);
});
