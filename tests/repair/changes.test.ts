/** F49 on real git worktrees; F14 matching rules. */
import { appendFileSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { MaintenanceIssue, SonarIssue } from '../../src/contracts/maintenance.js';
import { ChangeDetector } from '../../src/repair/index.js';
import { stillOpen } from '../../src/repair/issueResolution.js';
import { REDACTOR } from '../fakes/fixtures.js';
import { git, targetRepo } from '../helpers/gitRepo.js';

const repo = targetRepo({
  'src/a.ts': 'export const a = 1;\n',
  'src/b.ts': 'export const b = 1;\n',
  '.github/workflows/ci.yml': 'on: push\n',
  '.gitignore': 'dist\n.env\nnode_modules\n',
});
let n = 0;
async function detect(
  change: (path: string) => void,
  o: { files?: string[]; allowedRelated?: string[] } = {},
) {
  const ws = repo.worktree(`w${++n}`);
  change(ws.path);
  const before = git(ws.path, 'status', '--porcelain');
  const d = await new ChangeDetector({
    redactor: REDACTOR,
    ...(o.allowedRelated ? { allowedRelated: o.allowedRelated } : {}),
  }).detect({ ws, files: o.files ?? ['src/a.ts'], patchPath: join(repo.base, `p${n}.patch`) });
  expect(git(ws.path, 'status', '--porcelain')).toBe(before); // the worktree's own index is untouched
  return d;
}
const edit = (p: string) => writeFileSync(join(p, 'src/a.ts'), 'export const a = 2;\n');

describe('F49 ChangeDetector', () => {
  it('accepts an edit of the planned file and saves the patch', async () => {
    const d = await detect(edit);
    expect(d.violations).toEqual([]);
    expect(d.changeSet.files).toEqual([{ path: 'src/a.ts', status: 'M' }]);
    expect(d.changeSet.diffStat).toContain('1 file changed');
    expect(readFileSync(d.changeSet.patchPath, 'utf8')).toContain('+export const a = 2;');
    expect(git(repo.root, 'status', '--porcelain')).toBe('');
    expect(git(repo.root, 'rev-parse', 'main')).toBe(repo.baseSha);
  });
  it('reports no files when nothing changed, and ignores ignored files', async () => {
    const d = await detect((p) => writeFileSync(join(p, 'dist'), 'x'));
    expect(d).toMatchObject({ violations: [], changeSet: { files: [] } });
  });
  it('ignores what a build leaves in ignored directories, lockfiles of installed packages included', async () => {
    const d = await detect((p) => {
      edit(p);
      mkdirSync(join(p, 'node_modules/x'), { recursive: true });
      writeFileSync(join(p, 'node_modules/x/package-lock.json'), '{}');
    });
    expect(d.violations).toEqual([]);
  });
  it.each([
    ['another file', (p: string) => appendFileSync(join(p, 'src/b.ts'), '//'), /b\.ts is outside the plan/],
    ['a new file', (p: string) => writeFileSync(join(p, 'src/new file.ts'), ''), /new file\.ts is outside/],
    [
      'a protected file',
      (p: string) => appendFileSync(join(p, '.github/workflows/ci.yml'), '#'),
      /protected/,
    ],
    ['a new .env', (p: string) => writeFileSync(join(p, '.env.local'), 'A=1'), /protected/],
    [
      'a git-ignored .env',
      (p: string) => writeFileSync(join(p, '.env'), 'A=1'),
      /\.env \(ignored by git\).*protected/,
    ],
    ['a deletion', (p: string) => rmSync(join(p, 'src/a.ts')), /was deleted/],
    ['a commit', (p: string) => (edit(p), git(p, 'commit', '-qam', 'x')), /1 commit\(s\) were created/],
    ['a branch switch', (p: string) => (edit(p), git(p, 'switch', '-qc', `o${n}`)), /branch changed/],
    ['a rename', (p: string) => git(p, 'mv', 'src/a.ts', 'src/c.ts'), /c\.ts is outside/],
  ] as [string, (p: string) => void, RegExp][])('rejects %s', async (_name, change, why) => {
    expect((await detect(change)).violations.join('\n')).toMatch(why);
  });
  it.skipIf(process.platform === 'win32')('rejects a planned file that became a symlink', async () => {
    const d = await detect((p) => {
      rmSync(join(p, 'src/a.ts'));
      symlinkSync('/etc/hosts', join(p, 'src/a.ts'));
    });
    expect(d.violations).toEqual(['src/a.ts became a link']);
  });
  it('allows named related files in the same directory only', async () => {
    const both = (p: string) => (edit(p), appendFileSync(join(p, 'src/b.ts'), '//'));
    expect((await detect(both, { allowedRelated: ['src/b.ts'] })).violations).toEqual([]);
    expect((await detect(both, { allowedRelated: ['lib/b.ts'] })).violations).toHaveLength(1);
  });
});

describe('F14 stillOpen', () => {
  const target = {
    issueId: 'sonar:T',
    rule: 'r',
    filePath: 'f',
    line: 10,
    message: "unused 'a'",
  } as MaintenanceIssue;
  const neighbour = { ...target, issueId: 'sonar:N', line: 11, message: "unused 'b'" } as MaintenanceIssue;
  const f = (o: Partial<SonarIssue>) =>
    ({ key: 'x', rule: 'r', line: 10, message: "unused 'a'", ...o }) as SonarIssue;
  it.each([
    ['nothing found', [], [], false],
    ['the same key', [], [f({ key: 'T', line: 90, message: 'z' })], true],
    ['the same message after lines moved', [], [f({ line: 60 })], true],
    ['a new message within 5 lines', [], [f({ line: 14, message: 'new' })], true],
    ['a new message further away', [], [f({ line: 30, message: 'new' })], false],
    ['another rule', [], [f({ rule: 'q' })], false],
    ['only the known neighbour', [neighbour], [f({ line: 10, message: "unused 'b'" })], false],
    ['the neighbour and the target', [neighbour], [f({ message: "unused 'b'" }), f({})], true],
    ['a known twin at its own line', [{ ...target, issueId: 'sonar:W', line: 80 }], [f({ line: 79 })], false],
  ] as [string, MaintenanceIssue[], SonarIssue[], boolean][])('%s → %#', (_n, known, found, open) => {
    expect(stillOpen(target, [target, ...known], found) !== undefined).toBe(open);
  });
});
