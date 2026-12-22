/** git runs hooks of the target repository: they must not see NightGuard's credentials. Real git, real hook. */
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { gitEnv } from '../../src/core/secretEnv.js';
import { ExecaGit } from '../../src/repository/git.js';
import { targetRepo } from '../helpers/gitRepo.js';

const NAMES = ['SONAR_TOKEN', 'OPENAI_API_KEY', 'GITHUB_TOKEN'];
afterEach(() => NAMES.forEach((n) => delete process.env[n]));

it('a commit hook sees no credential', async () => {
  for (const n of NAMES) process.env[n] = `value-of-${n}`;
  const { root } = targetRepo({ 'a.ts': '1\n' }) as { root: string };
  const seen = join(root, '.git', 'seen');
  const hook = join(root, '.git', 'hooks', 'pre-commit');
  writeFileSync(hook, `#!/bin/sh\nenv > .git/seen\n`);
  chmodSync(hook, 0o755);
  writeFileSync(join(root, 'a.ts'), '2\n');
  const r = await new ExecaGit().run(root, [
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@t',
    'commit',
    '-am',
    'x',
  ]);
  expect(r.exitCode, r.stderr).toBe(0);
  expect(existsSync(seen)).toBe(true);
  expect(readFileSync(seen, 'utf8')).not.toContain('value-of-');
});

it('only a command that talks to the remote gets the GitHub token', () => {
  const env = { PATH: 'p', GITHUB_TOKEN: 'g', SONAR_TOKEN: 's', OPENAI_API_KEY: 'o' };
  expect(gitEnv(['-c', 'a=push', 'commit'], env)).toEqual({ PATH: 'p' });
  expect(gitEnv(['-c', 'a=b', 'push', 'origin'], env)).toEqual({ PATH: 'p', GITHUB_TOKEN: 'g' });
});
