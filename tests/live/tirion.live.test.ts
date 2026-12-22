/**
 * Live Tirion tests, started exactly as production does: CliTirionAdapter → Omega SubagentSupervisor.
 *
 *   NG_IT_TIRION_CLI=1  real Tirion binary, scripted local model. Checks our command line, exit codes and
 *                       file writes. It is NOT evidence of a real repair (F13): no model reasons here.
 *   NG_IT_TIRION=1      real binary and the provider configured in Tirion. Produces a real repair (F13, F47,
 *                       F49). Name extra provider variables in NG_TIRION_SECRET_ENV (comma separated).
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LLM_AGENT_DEFINITIONS } from '../../src/agents/definitions.js';
import { CliTirionAdapter } from '../../src/integrations/tirion/index.js';
import type { TirionInvocation } from '../../src/integrations/tirion/index.js';
import { ChangeDetector } from '../../src/repair/index.js';
import { buildOmega } from '../../src/runtime/omega.js';
import type { OmegaRuntimeHandle } from '../../src/runtime/omega.js';
import { REDACTOR, RUN_ID } from '../fakes/fixtures.js';
import { nightguardModel } from '../fakes/omegaModels.js';
import { git, targetRepo } from '../helpers/gitRepo.js';

const CLI = process.env.NG_IT_TIRION_CLI === '1';
const REAL = process.env.NG_IT_TIRION === '1';
const SOURCE = "import { join } from 'node:path';\nexport const a = 1;\n";
type Call = { name: string; args: Record<string, unknown> };

let omega: OmegaRuntimeHandle;
beforeAll(() => {
  if (!CLI && !REAL) return;
  omega = buildOmega(
    {
      model: 'scripted',
      storeDir: mkdtempSync(join(tmpdir(), 'ng-live-')),
      maxRunDurationMs: 60_000,
      providers: [nightguardModel()],
    },
    LLM_AGENT_DEFINITIONS,
    { scout: [], planner: [], verifier: [], reporter: [] },
  );
});
afterAll(() => omega?.dispose());

async function repair(
  text: string,
  o: { timeoutSec?: number; secretEnv?: string[]; extraArgs?: string[] } = {},
) {
  const repo = targetRepo({ 'src/a.ts': SOURCE });
  const workspace = repo.worktree('live');
  const runsDir = join(repo.base, 'runs');
  const adapter = new CliTirionAdapter({ runsDir, redactor: REDACTOR, extraArgs: o.extraArgs ?? [] });
  const inv = {
    executionId: 'x-live-1-repair',
    runId: RUN_ID,
    workspace,
    prompt: { text },
    timeoutSec: o.timeoutSec ?? 60,
  } as TirionInvocation;
  const call = adapter.buildArgs(inv);
  mkdirSync(dirname(call.resultFile), { recursive: true });
  const id = await omega.startSubagent({
    profileId: 'repair',
    name: 'Tirion repair',
    command: call.command,
    args: call.args,
    task: call.stdin,
    timeoutMs: ((o.timeoutSec ?? 60) + 60) * 1000,
    root: workspace.path,
    secretEnv: o.secretEnv ?? [],
  });
  const out = await omega.waitSubagent(id);
  const result = adapter.parseResult(call.resultFile, out.exitCode, out.stderr);
  const detection = await new ChangeDetector({ redactor: REDACTOR }).detect({
    ws: workspace,
    files: ['src/a.ts'],
    patchPath: adapter.file(inv, 'patch'),
  });
  return { repo, workspace, out, result, exit: adapter.mapExit(result), detection };
}

describe.runIf(CLI)('real Tirion CLI with a scripted model', () => {
  let server: Server;
  let script: Call[] | 'hang' = [];
  const saved = { home: process.env.TIRION_HOME, offline: process.env.TIRION_OFFLINE };
  const secretEnv = ['TIRION_HOME', 'TIRION_OFFLINE'];
  const extraArgs = ['--build-provider-profile', 'vllm', '--build-base-model', 'scripted'];

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (d: Buffer) => (body += d.toString()));
      req.on('end', () => {
        if (req.method === 'GET')
          return res.end('{"object":"list","data":[{"id":"scripted","object":"model"}]}');
        if (script === 'hang') return;
        const { messages } = JSON.parse(body) as { messages: { role: string }[] };
        const next = script[messages.filter((m) => m.role === 'tool').length];
        const chunk = (delta: object, finish: string | null = null) =>
          res.write(
            `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', model: 'scripted', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`,
          );
        res.setHeader('content-type', 'text/event-stream');
        if (next) {
          const fn = { name: next.name, arguments: JSON.stringify(next.args) };
          chunk({
            role: 'assistant',
            tool_calls: [{ index: 0, id: `k${messages.length}`, type: 'function', function: fn }],
          });
          chunk({}, 'tool_calls');
        } else {
          chunk({ role: 'assistant', content: 'Removed the unused import.' });
          chunk({}, 'stop');
        }
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const home = mkdtempSync(join(tmpdir(), 'ng-tirion-home-'));
    mkdirSync(join(home, 'config'));
    writeFileSync(
      join(home, 'config', 'user-settings.toml'),
      `[provider_profiles.vllm]\nbase_url = "http://127.0.0.1:${(server.address() as AddressInfo).port}/v1"\n` +
        `[provider_profiles.vllm.authentication.primary]\nsource = "none"\n`,
    );
    process.env.TIRION_HOME = home;
    process.env.TIRION_OFFLINE = '1';
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    for (const [k, v] of [
      ['TIRION_HOME', saved.home],
      ['TIRION_OFFLINE', saved.offline],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const go = (s: typeof script, timeoutSec?: number) => {
    script = s;
    return repair('Remove the unused import.', {
      secretEnv,
      extraArgs,
      ...(timeoutSec ? { timeoutSec } : {}),
    });
  };
  const read: Call = {
    name: 'read_slice',
    args: { path: 'src/a.ts', start_line: null, end_line: null, limit: null, pages: null },
  };
  const patch: Call = {
    name: 'apply_patch',
    args: {
      operations: [
        {
          kind: 'search_replace',
          path: 'src/a.ts',
          search: "import { join } from 'node:path';\n",
          replace: '',
          allow_multiple: null,
          start_line: null,
          contents: null,
        },
      ],
    },
  };

  it('V-TI-01 / V-TI-02: build mode edits a file without asking and writes the result file', async () => {
    const r = await go([read, patch]);
    expect(r.result, r.out.stderr).toMatchObject({
      exitCode: 0,
      outputStatus: 'available',
      exitClassification: 'success',
      finalText: expect.stringContaining('Removed the unused import.') as string,
    });
    expect(r.exit).toEqual({ nextState: 'verifying' });
    expect(readFileSync(join(r.workspace.path, 'src/a.ts'), 'utf8')).toBe('export const a = 1;\n');
    expect(r.detection).toMatchObject({
      violations: [],
      changeSet: { files: [{ path: 'src/a.ts', status: 'M' }] },
    });
    // V-TI-03: Tirion neither committed nor switched branch, and the main checkout is untouched
    expect(git(r.repo.root, 'rev-parse', 'main')).toBe(r.repo.baseSha);
    expect(git(r.repo.root, 'status', '--porcelain')).toBe('');
  }, 90_000);

  it('a write outside the workspace is refused as a permission failure', async () => {
    const path = join(tmpdir(), `ng-escape-${process.pid}.txt`);
    const r = await go([{ name: 'write_file', args: { path, content: 'x', then_run: null } }]);
    expect(r.exit.error?.code, r.out.stderr).toBe('TIRION_PERMISSION_DENIED');
    expect(() => readFileSync(path)).toThrow();
  }, 90_000);

  it('F51: --timeout ends a hung run as TIRION_TIMEOUT', async () => {
    const r = await go('hang', 5);
    expect(r.result.exitCode).toBe(143);
    expect(r.exit.error?.code).toBe('TIRION_TIMEOUT');
  }, 90_000);

  it('F47: preflight sees the version; without a provider the run ends as TIRION_AUTH_MISSING', async () => {
    const pre = await new CliTirionAdapter({ runsDir: tmpdir(), redactor: REDACTOR }).preflight();
    expect(pre.ok && pre.value.version).toMatch(/^\d+\.\d+/);
    const home = process.env.TIRION_HOME;
    process.env.TIRION_HOME = mkdtempSync(join(tmpdir(), 'ng-tirion-empty-'));
    try {
      // offline mode would hide the message behind its own refusal
      expect((await repair('hi', { secretEnv: ['TIRION_HOME'] })).exit.error?.code).toBe(
        'TIRION_AUTH_MISSING',
      );
    } finally {
      if (home) process.env.TIRION_HOME = home;
    }
  }, 90_000);
});

describe.runIf(REAL)('real Tirion repair', () => {
  it('F13 / F47 / F49: removes a seeded unused import; the default branch is unchanged', async () => {
    const r = await repair(
      'Remove the unused import in src/a.ts. Modify only that file. Do not commit or switch branches.',
      {
        timeoutSec: 300,
        secretEnv: ['TIRION_CREDENTIALS_JSON', ...(process.env.NG_TIRION_SECRET_ENV?.split(',') ?? [])],
      },
    );
    expect(r.exit.error, r.out.stderr).toBeUndefined();
    expect(r.detection.violations).toEqual([]);
    expect(r.detection.changeSet.files).toEqual([{ path: 'src/a.ts', status: 'M' }]);
    expect(git(r.repo.root, 'rev-parse', 'main')).toBe(r.repo.baseSha);
    console.log(readFileSync(r.detection.changeSet.patchPath, 'utf8'));
  }, 420_000);
});
