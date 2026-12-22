import { promises as fs } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { NodeCommandRunner, minimalEnv, parseCommand } from '../../src/verification/CommandRunner.js';
import { tmpDir } from '../helpers/deeraj.js';

const node = process.execPath;
const run = (code: string, o: { timeoutSec?: number; cap?: number } = {}) =>
  new NodeCommandRunner(o.cap, 500).run({
    id: 'c',
    argv: [node, '-e', code],
    cwd: process.cwd(),
    timeoutSec: o.timeoutSec ?? 30,
    logDir: tmpDir(),
  });

describe('CommandRunner (F54, F78)', () => {
  it('captures exit codes and output to files', async () => {
    const r = await run('console.log("hi"); console.error("oops"); process.exit(3)');
    expect(r.exitCode).toBe(3);
    expect(r.timedOut).toBe(false);
    expect(await fs.readFile(r.stdoutPath, 'utf8')).toContain('hi');
    expect(await fs.readFile(r.stderrPath, 'utf8')).toContain('oops');
  });
  it('kills on timeout', async () => {
    const r = await run('setInterval(()=>{}, 1000)', { timeoutSec: 1 });
    expect(r.timedOut).toBe(true);
    expect(r.exitCode).toBeNull();
  }, 20_000);
  it('caps output', async () => {
    const r = await run('process.stdout.write("x".repeat(50000))', { cap: 1000 });
    const out = await fs.readFile(r.stdoutPath, 'utf8');
    expect(out.length).toBeLessThan(1200);
    expect(out).toContain('truncated');
  });
  it('rejects shell metacharacters with CONFIG_INVALID; parses quotes', () => {
    for (const c of ['npm test; rm -rf /', 'a | b', 'a && b', 'a > f', 'echo $HOME', 'echo `id`'])
      expect(() => parseCommand(c)).toThrow(/CONFIG_INVALID/);
    expect(parseCommand('npm run "build all"')).toEqual(['npm', 'run', 'build all']);
  });
  it('never forwards tokens to children', async () => {
    process.env.GITHUB_TOKEN = 'secret';
    const env = minimalEnv({ SONAR_TOKEN: 's', FOO: 'bar' });
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.SONAR_TOKEN).toBeUndefined();
    expect(env).toMatchObject({ CI: '1', FOO: 'bar' });
    const r = await run('console.log(process.env.GITHUB_TOKEN ?? "none")');
    expect((await fs.readFile(r.stdoutPath, 'utf8')).trim()).toBe('none');
    delete process.env.GITHUB_TOKEN;
  });
});
