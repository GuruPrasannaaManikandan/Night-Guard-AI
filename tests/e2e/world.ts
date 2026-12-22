/**
 * The world around `node dist/cli.js` for the end-to-end tests. NightGuard itself is the built program, with
 * nothing replaced. Stand-ins: the services (an OpenAI-style model, SonarQube and GitHub, over HTTP) and two
 * programs (Tirion, the SonarQube scanner behind `npx`). The target is a real npm project with a dependency,
 * and pushes go to a real bare repository.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ExecutionEvent } from '../../src/contracts/events.js';
import type { RunState } from '../../src/contracts/persistence.js';
import type { MorningReport } from '../../src/contracts/report.js';
import type { Task } from '../../src/contracts/tasks.js';
import type { VerificationResult } from '../../src/contracts/verification.js';
import { TOOL_NAMES } from '../../src/agents/definitions.js';
import { nodeArgs } from '../helpers/build.js';

const here = (f: string): string => fileURLToPath(new URL(f, import.meta.url));
const ROOT = here('../..');
const WIN = process.platform === 'win32';
export const SECRETS = {
  GITHUB_TOKEN: `ghp_${'a1B2'.repeat(9)}`,
  SONAR_TOKEN: `sqp_${'c3D4'.repeat(10)}`,
  OPENAI_API_KEY: `sk-${'e5F6'.repeat(10)}`,
};

/** Programs in one directory: `npx` for PATH and the `tirion` executable. */
function programs(dir: string): { path: string; tirion: string } {
  mkdirSync(dir, { recursive: true });
  const scanner = here('./scanner.mjs');
  const fake = here('../fixtures/fake-tirion.mjs');
  if (!WIN) {
    for (const [name, script] of [
      ['npx', scanner],
      ['tirion', fake],
    ] as const) {
      writeFileSync(join(dir, name), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
      chmodSync(join(dir, name), 0o755);
    }
    return { path: dir, tirion: join(dir, 'tirion') };
  }
  writeFileSync(join(dir, 'npx.cmd'), `@"${process.execPath}" "${scanner}" %*\r\n`);
  // Omega starts Tirion without a shell, so on Windows it has to be a real .exe: a small launcher, compiled
  // with the C# compiler that is part of Windows.
  const exe = join(dir, 'tirion.exe');
  const source = join(dir, 'tirion.cs');
  const quote = (s: string) => `@"${s}"`;
  writeFileSync(
    source,
    `using System; using System.Diagnostics; using System.Linq;
class P { static int Main(string[] a) {
  var args = string.Join(" ", new[]{${quote(fake)}}.Concat(a).Select(x => "\\"" + x + "\\""));
  var i = new ProcessStartInfo(${quote(process.execPath)}, args){ UseShellExecute = false };
  using (var p = Process.Start(i)) { p.WaitForExit(); return p.ExitCode; } } }`,
  );
  const csc = 'C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe';
  execFileSync(csc, ['/nologo', '/r:System.Core.dll', `/out:${exe}`, source], { stdio: 'pipe' });
  return { path: dir, tirion: exe };
}

export interface Pull {
  number: number;
  title: string;
  body: string;
  draft: boolean;
  state: 'open' | 'closed';
  head: { ref: string; sha: string };
  base: { ref: string };
  user: { login: string };
  html_url: string;
  created_at: string;
  updated_at: string;
}
/** What Tirion does for the issue of one file; the format of tests/fixtures/fake-tirion.mjs. */
export type Repair = Record<string, unknown>;

export const fix = (f: string): Repair => ({ write: { [`src/${f}.ts`]: `export const ${f} = 1;\n` } });
/** Edits the file but leaves the issue in place. */
export const useless = (f: string): Repair => ({
  write: { [`src/${f}.ts`]: `import x from "x";\n// tried\nexport const ${f} = 1;\n` },
});

export class World {
  readonly root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ng e2e '))); // with a space, on purpose
  readonly target = join(this.root, 'target');
  readonly home = join(this.root, 'nightguard');
  readonly pulls: Pull[] = [];
  readonly requests: string[] = [];
  /** Pull request creation answers 422. */
  refusePulls = false;
  /** Extra check runs per commit, for PR monitoring. */
  checks: { id: number; name: string; status: string; conclusion: string | null }[] = [];
  /** The project's pattern for long-lived branches; what they do: docs/evidence/spikes/sonar-branches.md. */
  longLived = /^((branch|release)-.*|nightguard-full\/.*)$/;
  /** The token may not read the project's settings. */
  settingsHidden = false;
  /** Every scan in order, with the branch type SonarQube gave it and the issues that are still in the code. */
  readonly scans: { branch: string; type: 'SHORT' | 'LONG'; issues: string[] }[] = [];
  private server!: Server;
  private url = '';
  private bin!: ReturnType<typeof programs>;

  constructor(private readonly repairs: Record<string, Repair>) {}

  static async create(repairs: Record<string, Repair>, config: Record<string, unknown> = {}): Promise<World> {
    const w = new World(repairs);
    w.bin = programs(join(w.root, 'bin'));
    w.server = createServer((q, r) => void w.answer(q, r));
    await new Promise<void>((done) => w.server.listen(0, '127.0.0.1', done));
    w.url = `http://127.0.0.1:${(w.server.address() as AddressInfo).port}`;
    w.makeTarget();
    w.configure(config);
    return w;
  }

  close(): void {
    this.server.closeAllConnections();
    this.server.close();
    try {
      rmSync(this.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // Windows may still hold a file of a killed process; the directory is in the temporary folder
    }
  }

  // ------------------------------------------------------------------ target repository
  git(...args: string[]): string {
    return execFileSync('git', args, {
      cwd: this.target,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  }

  private makeTarget(): void {
    const write = (file: string, text: string) => {
      mkdirSync(dirname(join(this.target, file)), { recursive: true });
      writeFileSync(join(this.target, file), text);
    };
    write('tools/checker/package.json', '{"name":"checker","version":"1.0.0","bin":"cli.cjs"}');
    write('tools/checker/cli.cjs', "#!/usr/bin/env node\nconsole.log(' Tests  2 passed (2)');\n");
    const scripts = { build: 'checker', test: 'checker' };
    const devDependencies = { checker: 'file:tools/checker' };
    write('package.json', JSON.stringify({ name: 'target', version: '1.0.0', scripts, devDependencies }));
    write('.gitignore', 'node_modules\n');
    for (const f of Object.keys(this.repairs))
      write(`src/${f}.ts`, `import x from "x";\nexport const ${f} = 1;\n`);
    const npm = ['npm', 'install', '--package-lock-only', '--no-audit', '--no-fund'];
    const [cmd, ...rest] = WIN ? ['cmd.exe', '/d', '/s', '/c', ...npm] : npm;
    execFileSync(cmd as string, rest, { cwd: this.target, stdio: 'pipe' });
    this.git('init', '-q', '-b', 'main');
    for (const [k, v] of Object.entries({ 'user.email': 't@t', 'user.name': 't', 'core.autocrlf': 'false' }))
      this.git('config', k, v);
    this.git('add', '-A');
    this.git('commit', '-qm', 'initial');
    // the address names GitHub, the pushes stay here
    execFileSync('git', ['init', '-q', '--bare', join(this.root, 'origin.git')]);
    this.git('remote', 'add', 'origin', 'https://github.com/acme/target.git');
    this.git('remote', 'set-url', '--push', 'origin', join(this.root, 'origin.git'));
    this.git('update-ref', 'refs/remotes/origin/main', 'main');
    this.git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'); // as `git clone` does
  }

  /** NightGuard runs in a directory of its own next to the target, as documented (matrix §6.2). */
  configure(over: Record<string, unknown> = {}): void {
    mkdirSync(this.home, { recursive: true });
    const config = {
      repository: { path: '../target' },
      sonar: { baseUrl: `${this.url}/sonar`, organization: 'acme', projectKey: 'target' },
      omega: { model: 'openai:gpt-4o-mini' },
      tirion: { binary: this.bin.tirion, timeoutSec: 60 },
      limits: { stopWhenIdle: true, maxAttempts: 2 },
      ...over,
    };
    writeFileSync(join(this.home, 'nightguard.config.json'), JSON.stringify(config, null, 2));
  }

  // ------------------------------------------------------------------ the program
  start(
    args: string[],
    env: Record<string, string | undefined> = {},
  ): ChildProcess & { output: () => string } {
    const child = spawn(process.execPath, [...nodeArgs(), join(ROOT, 'dist/cli.js'), ...args], {
      cwd: this.home,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ...SECRETS,
        TIRION_CREDENTIALS_JSON: '{"provider":"x"}',
        OPENAI_BASE_URL: `${this.url}/v1`,
        GITHUB_API_URL: `${this.url}/github`,
        NIGHTGUARD_RUNS_DIR: '',
        PATH: `${this.bin.path}${delimiter}${process.env.PATH ?? ''}`,
        ...env,
      },
    });
    let output = '';
    for (const s of [child.stdout, child.stderr]) s.on('data', (d: Buffer) => (output += d.toString()));
    return Object.assign(child, { output: () => output });
  }

  async cli(
    args: string[],
    env: Record<string, string | undefined> = {},
  ): Promise<{ code: number | null; out: string }> {
    const child = this.start(args, env);
    const code = await new Promise<number | null>((done) => child.on('close', done));
    return { code, out: child.output() };
  }

  // ------------------------------------------------------------------ what a run left behind
  runs(): string[] {
    const index = join(this.home, 'runs/index.json');
    if (!existsSync(index)) return [];
    return (JSON.parse(readFileSync(index, 'utf8')) as { runId: string }[]).map((r) => r.runId);
  }
  runDir(runId = this.runs().at(-1) as string): string {
    return join(this.home, 'runs', runId);
  }
  read<T>(file: string, runId?: string): T {
    return JSON.parse(readFileSync(join(this.runDir(runId), file), 'utf8')) as T;
  }
  state = (runId?: string): RunState => this.read('state.json', runId);
  /** The stored verification of one attempt at the issue of one file. */
  verified(file: string, attempt: number): VerificationResult {
    return this.read(`verification/x-${this.task(file).taskId}-${attempt}-verify/result.json`);
  }
  report = (runId?: string): MorningReport => this.read('report.json', runId);
  task(file: string, runId?: string): Task {
    const t = Object.values(this.state(runId).tasks).find((x) => x.issueId === `sonar:K${file}`);
    if (!t) throw new Error(`no task for ${file}`);
    return t;
  }
  events(runId?: string): ExecutionEvent[] {
    const text = readFileSync(join(this.runDir(runId), 'events.jsonl'), 'utf8');
    return text
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as ExecutionEvent);
  }
  /** Ends a run's process the way a power cut does, together with what it had started. */
  kill(runId?: string): void {
    const { pid } = this.read<{ pid: number }>('pid.json', runId);
    if (WIN) spawnSync('taskkill', ['/pid', String(pid), '/T', '/F']);
    else process.kill(pid, 'SIGKILL'); // the Tirion stand-in ends when its parent is gone
  }

  // ------------------------------------------------------------------ services
  private async answer(q: IncomingMessage, r: ServerResponse): Promise<void> {
    let body = '';
    for await (const chunk of q) body += String(chunk);
    const u = new URL(q.url ?? '/', this.url);
    this.requests.push(`${q.method} ${u.pathname}${u.search}`);
    const send = (value: unknown, status = 200) => {
      r.writeHead(status, { 'content-type': 'application/json' });
      r.end(typeof value === 'string' ? value : JSON.stringify(value));
    };
    if (u.pathname === '/v1/responses') return this.model(JSON.parse(body) as ModelRequest, r);
    if (u.pathname.startsWith('/sonar')) return this.sonar(u, send);
    if (u.pathname.startsWith('/github')) return this.github(q.method ?? '', u, body, send);
    send({}, 404);
  }

  /** A model that calls each of the agent's tools once, in order, then answers. Omega's streaming protocol. */
  private model(req: ModelRequest, r: ServerResponse): void {
    const offered = (req.tools ?? []).map((t) => t.name);
    const mine = Object.values(TOOL_NAMES).find((names) => offered.includes(names[0])) ?? [];
    const input = Array.isArray(req.input) ? req.input : [];
    const called = input.filter((i) => i.type === 'function_call').map((i) => i.name);
    const probe = JSON.stringify(req.input).includes('Health check');
    const next = probe ? undefined : mine.find((n) => !called.includes(n));
    const id = `i${this.requests.length}`;
    const args =
      next === 'render_report' ? '{"narrative":"A quiet night, all numbers come from the run."}' : '{}';
    const item = next
      ? {
          type: 'function_call',
          id: `fc_${id}`,
          call_id: `call_${id}`,
          name: next,
          arguments: args,
          status: 'completed',
        }
      : {
          type: 'message',
          id: `msg_${id}`,
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: probe ? 'OK' : 'done', annotations: [] }],
        };
    const response = {
      id: `resp_${id}`,
      object: 'response',
      model: 'gpt-4o-mini',
      status: 'completed',
      output: [item],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    };
    r.writeHead(200, { 'content-type': 'text/event-stream' });
    const events: Record<string, unknown>[] = [
      { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item },
      ...(next
        ? [
            {
              type: 'response.function_call_arguments.done',
              item_id: item.id,
              output_index: 0,
              arguments: args,
            },
          ]
        : [
            {
              type: 'response.output_text.delta',
              item_id: item.id,
              output_index: 0,
              content_index: 0,
              delta: probe ? 'OK' : 'done',
            },
          ]),
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response },
    ];
    events.forEach((e, i) =>
      r.write(`event: ${String(e.type)}\ndata: ${JSON.stringify({ ...e, sequence_number: i })}\n\n`),
    );
    r.end();
  }

  private sonar(u: URL, send: (v: unknown, status?: number) => void): void {
    const p = (k: string) => u.searchParams.get(k);
    const open = (read: (file: string) => string) =>
      Object.entries(this.repairs)
        .filter(([f]) => read(`src/${f}.ts`).startsWith('import x'))
        .map(([f, repair]) => ({
          key: `K${f}`,
          rule: 'typescript:S1128',
          type: 'CODE_SMELL',
          severity: 'MINOR',
          component: `target:src/${f}.ts`,
          line: 1,
          message: `Remove this unused import. FAKE_TIRION ${JSON.stringify(repair)}`,
          status: 'OPEN',
          tags: [],
          creationDate: '2026-12-21T10:00:00+0000',
        }));
    switch (u.pathname.replace('/sonar', '')) {
      case '/test/analysed': {
        // the analysis sees the content at the time of the scan
        const dir = p('dir') as string;
        const issues = open((f) => readFileSync(join(dir, f), 'utf8')).map((i) => i.key);
        const branch = p('branch') as string;
        const type = // decided by the first scan of a branch
          this.scans.find((s) => s.branch === branch)?.type ??
          (this.longLived.test(branch) ? 'LONG' : 'SHORT');
        return send({ ceTaskId: `CE${this.scans.push({ branch, type, issues })}` });
      }
      case '/api/authentication/validate':
        return send({ valid: true });
      case '/api/components/show':
        return send({ component: { key: p('component'), name: 'Target', organization: 'acme' } });
      case '/api/rules/show':
        return send({ rule: { key: p('key'), name: 'Unused import', mdDesc: 'Remove it.' } });
      case '/api/ce/task':
        return send({ task: { id: p('id'), status: 'SUCCESS', analysisId: p('id')?.replace('CE', 'AN') } });
      case '/api/qualitygates/project_status': {
        // the first scan of a long-lived branch has no quality gate
        const scan = this.scans[Number(p('analysisId')?.slice(2)) - 1];
        return send({ projectStatus: { status: scan?.type === 'LONG' ? 'NONE' : 'OK', conditions: [] } });
      }
      case '/api/settings/values':
        if (this.settingsHidden) return send({ errors: [{ msg: 'Insufficient privileges' }] }, 403);
        return send({
          settings: [
            { key: 'sonar.branch.longLivedBranches.regex', value: this.longLived.source.slice(1, -1) },
            { key: 'sonar.autoscan.enabled', value: 'false' },
          ],
        });
      case '/api/project_branches/list':
        return send({
          branches: [{ name: 'main', isMain: true, type: 'LONG' }, ...this.scans].map((b) => ({
            name: 'branch' in b ? b.branch : b.name,
            type: b.type,
          })),
        });
      case '/api/issues/search': {
        // Issues that main has too are not listed on a short-lived branch; an unknown branch has none.
        const on = p('branch');
        const scan = this.scans.findLast((s) => s.branch === on);
        const known = !on ? undefined : scan?.type === 'LONG' ? scan.issues : [];
        const issues = open((f) => this.git('show', `main:${f}`))
          .filter((i) => !known || known.includes(i.key))
          .filter((i) => p('componentKeys') === 'target' || p('componentKeys') === i.component);
        return send({
          paging: { pageIndex: 1, pageSize: 500, total: issues.length },
          issues,
          components: [],
        });
      }
      default:
        return send({}, 404);
    }
  }

  /** GitHub's own time format, without milliseconds. */
  private github(method: string, u: URL, body: string, send: (v: unknown, status?: number) => void): void {
    const now = new Date().toISOString().replace(/\.\d+Z/, 'Z');
    const path = u.pathname.replace('/github/repos/acme/target', '');
    if (path === '')
      return send({
        owner: { login: 'acme' },
        name: 'target',
        full_name: 'acme/target',
        default_branch: 'main',
        private: true,
        html_url: 'https://github.com/acme/target',
        permissions: { push: true, pull: true },
      });
    if (path === '/pulls' && method === 'GET') {
      const head = u.searchParams.get('head')?.replace('acme:', '');
      return send(this.pulls.filter((x) => !head || x.head.ref === head));
    }
    if (path === '/pulls' && method === 'POST') {
      if (this.refusePulls) return send({ message: 'Validation Failed' }, 422);
      const i = JSON.parse(body) as {
        title: string;
        head: string;
        base: string;
        body: string;
        draft: boolean;
      };
      const number = this.pulls.length + 1;
      const pull: Pull = {
        number,
        title: i.title,
        body: i.body,
        draft: i.draft,
        state: 'open',
        head: { ref: i.head, sha: 'f'.repeat(40) },
        base: { ref: i.base },
        user: { login: 'nightguard' },
        html_url: `https://github.com/acme/target/pull/${number}`,
        created_at: now,
        updated_at: now,
      };
      this.pulls.push(pull);
      return send(pull, 201);
    }
    if (/^\/commits\/.+\/check-runs$/.test(path))
      return send({ total_count: this.checks.length, check_runs: this.checks });
    if (/^\/actions\/jobs\/\d+\/logs$/.test(path))
      return send(
        '##[group]Run tests\nerror TS2322: not assignable\n##[error]Process completed with exit code 1.',
      );
    send({ message: 'Not Found' }, 404);
  }
}

interface ModelRequest {
  tools?: { name: string }[];
  input: string | { type?: string; name?: string }[];
}

export async function until(ok: () => boolean, ms = 60_000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
    try {
      if (ok()) return;
    } catch {
      // the file is not there yet, or is being replaced
    }
  }
  throw new Error('waited too long');
}
