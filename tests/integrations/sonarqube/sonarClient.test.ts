/** F07, F08: the real client against a local HTTP server. The live check is tests/live/sonar.live.test.ts. */
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HttpSonarClient,
  retryAfterMs,
  sonarAnalysisPort,
} from '../../../src/integrations/sonarqube/SonarClient.js';

const TOKEN = 'squ_' + 'a'.repeat(40);
let server: Server | undefined;
afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

type Handler = (url: URL, res: ServerResponse, req: IncomingMessage, n: number) => void;
async function client(handler: Handler, token: string | undefined = TOKEN) {
  const waits: number[] = [];
  const urls: URL[] = [];
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    urls.push(url);
    handler(url, res, req, urls.length);
  });
  await new Promise<void>((r) => server?.listen(0, '127.0.0.1', r));
  const c = new HttpSonarClient({
    config: {
      baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
      organization: 'org',
      projectKey: 'org_demo',
    },
    token,
    sleep: async (ms) => void waits.push(ms),
  });
  return { c, waits, urls };
}
const send = (res: ServerResponse, status: number, body: unknown = {}, headers = {}) =>
  res.writeHead(status, headers).end(typeof body === 'string' ? body : JSON.stringify(body));
const issue = (key: string) => ({
  key,
  rule: 'r',
  component: 'org_demo:src/a.ts',
  message: 'm',
  status: 'OPEN',
});
const codeOf = (r: { ok: boolean; error?: { code: string } }) => (r.ok ? 'ok' : r.error?.code);

describe('HttpSonarClient', () => {
  it('sends the bearer token and returns the configured project', async () => {
    const { c, urls } = await client((_u, res, req) =>
      req.headers.authorization === `Bearer ${TOKEN}`
        ? send(res, 200, { component: { key: 'org_demo', name: 'Demo', visibility: 'public' } })
        : send(res, 401),
    );
    const r = await c.getProject();
    expect(r).toEqual({
      ok: true,
      value: { key: 'org_demo', name: 'Demo', organization: 'org', visibility: 'public' },
    });
    expect(urls[0]?.searchParams.get('component')).toBe('org_demo');
  });

  it('reads the branch type; an unknown branch is not an empty one', async () => {
    // Shape recorded from sonarcloud.io for demo-target, 2026-12-22 (fields shortened).
    const branches = [
      { name: 'nightguard/manual/branch-scan-1', isMain: false, type: 'SHORT', mergeBranch: 'main' },
      { name: 'main', isMain: true, type: 'LONG', status: { qualityGateStatus: 'OK' } },
      { name: 'odd', type: 'NEW_KIND' },
    ];
    const { c, urls } = await client((_u, res) => send(res, 200, { branches }));
    const of = async (n: string) => (await c.getBranchType(n)) as { value?: string };
    expect((await of('nightguard/manual/branch-scan-1')).value).toBe('SHORT');
    expect((await of('main')).value).toBe('LONG');
    expect((await of('odd')).value).toBe('unknown');
    expect(await of('never-scanned')).toEqual({ ok: true, value: undefined });
    expect(urls[0]?.pathname).toBe('/api/project_branches/list');
    expect(urls[0]?.searchParams.get('project')).toBe('org_demo');
  });

  it('reads project settings', async () => {
    // Shape recorded from sonarcloud.io for demo-target, 2026-12-22.
    const settings = [
      { key: 'sonar.autoscan.enabled', value: 'false', parentValue: 'true', parentOrigin: 'INSTANCE' },
      { key: 'multi', values: ['a'] },
    ];
    const { c, urls } = await client((_u, res) => send(res, 200, { settings }));
    expect(await c.getSettings(['sonar.autoscan.enabled', 'multi'])).toEqual({
      ok: true,
      value: { 'sonar.autoscan.enabled': 'false' },
    });
    expect(urls[0]?.searchParams.get('component')).toBe('org_demo');
  });

  it.each([
    [401, 'SONAR_AUTH_FAILED', 0],
    [403, 'SONAR_FORBIDDEN', 0],
    [404, 'SONAR_PROJECT_NOT_FOUND', 0],
    [429, 'SONAR_RATE_LIMITED', 4],
    [503, 'SONAR_UNAVAILABLE', 4],
    [400, 'SONAR_RETRIEVAL_FAILED', 0],
    [302, 'SONAR_RETRIEVAL_FAILED', 0],
  ])('HTTP %i maps to %s after %i retries, without the token', async (status, code, retries) => {
    const { c, waits } = await client((_u, res) =>
      send(res, status, TOKEN, { location: 'http://127.0.0.1:1/' }),
    );
    const r = await c.getProject();
    expect(codeOf(r)).toBe(code);
    expect(waits).toEqual([2_000, 8_000, 30_000, 60_000].slice(0, retries));
    expect(JSON.stringify(r)).not.toContain(TOKEN);
  });

  it('recovers after transient failures and honours Retry-After', async () => {
    const { c, waits } = await client((_u, res, _q, n) =>
      n === 1
        ? send(res, 429, {}, { 'retry-after': '7' })
        : n === 2
          ? send(res, 500)
          : send(res, 200, { valid: true }),
    );
    expect(await c.validateAuth()).toEqual({ ok: true, value: { valid: true } });
    expect(waits).toEqual([7_000, 8_000]);
    expect(retryAfterMs('Tue, 22 Dec 2026 10:00:10 GMT', Date.parse('2026-12-22T10:00:00Z'))).toBe(10_000);
  });

  it('reports an invalid or missing token, an unreachable server and a non-JSON answer', async () => {
    const a = await client((_u, res) => send(res, 200, { valid: false }));
    expect(codeOf(await a.c.validateAuth())).toBe('SONAR_AUTH_FAILED');
    const none = new HttpSonarClient({
      config: { baseUrl: 'https://sonarcloud.io', organization: 'o', projectKey: 'p' },
      token: '',
    });
    expect(codeOf(await none.validateAuth())).toBe('SONAR_AUTH_FAILED');
    const dead = new HttpSonarClient({
      config: { baseUrl: 'http://127.0.0.1:1', organization: 'o', projectKey: 'p' },
      token: TOKEN,
      backoffMs: [],
    });
    expect(codeOf(await dead.getProject())).toBe('SONAR_UNAVAILABLE');
    await new Promise<void>((r) => server?.close(() => r()));
    const b = await client((_u, res) => send(res, 200, '<html>'));
    expect(codeOf(await b.c.searchIssues({}))).toBe('SONAR_RETRIEVAL_FAILED');
  });

  it('refuses to send the token over plain http', () => {
    expect(
      () =>
        new HttpSonarClient({
          config: { baseUrl: 'http://sonar.example.com', organization: 'o', projectKey: 'p' },
          token: TOKEN,
        }),
    ).toThrow(/https/);
  });

  const paged: (fail?: number) => Handler = (failPage) => (u, res) => {
    const p = Number(u.searchParams.get('p'));
    if (p === failPage) return send(res, 500);
    const keys = [['A', 'B'], ['C', 'D'], ['E']][p - 1] ?? [];
    send(res, 200, { paging: { total: 5 }, issues: keys.map(issue) });
  };
  it('reads three pages', async () => {
    const { c, urls } = await client(paged());
    const r = await c.searchIssues({ pageSize: 2, branch: 'nightguard/x' });
    expect(r.ok && r.value.issues.map((i) => i.key)).toEqual(['A', 'B', 'C', 'D', 'E']);
    expect(r.ok && r.value.meta).toMatchObject({ total: 5, fetched: 5, complete: true, pages: 3 });
    expect(Object.fromEntries(urls[0]?.searchParams ?? [])).toMatchObject({
      componentKeys: 'org_demo',
      organization: 'org',
      resolved: 'false',
      branch: 'nightguard/x',
    });
  });
  it('a persistent 500 on a later page gives complete=false; on the first page an error', async () => {
    const { c, waits } = await client(paged(2));
    const r = await c.searchIssues({ pageSize: 2 });
    expect(r.ok && r.value.meta).toMatchObject({ total: 5, fetched: 2, complete: false });
    expect(waits).toHaveLength(4);
    await new Promise<void>((done) => server?.close(() => done()));
    const first = await client(paged(1));
    expect(codeOf(await first.c.searchIssues({ pageSize: 2 }))).toBe('SONAR_UNAVAILABLE');
  });

  it('splits a result above 10,000 by severity', async () => {
    const { c, urls } = await client((u, res) => {
      const sev = u.searchParams.get('severities');
      send(res, 200, sev ? { total: 1, issues: [issue(sev)] } : { total: 10_001, issues: [issue('x')] });
    });
    const r = await c.searchIssues({});
    expect(urls.slice(1).map((u) => u.searchParams.get('severities'))).toHaveLength(5);
    expect(r.ok && r.value.meta).toMatchObject({ total: 10_001, fetched: 5, complete: false });
  });

  it('normalises issues without inventing missing fields', async () => {
    const body = readFileSync(new URL('../../fixtures/sonar/issues.json', import.meta.url), 'utf8');
    const { c } = await client((_u, res) => send(res, 200, body));
    const r = await c.searchIssues({});
    if (!r.ok) throw new Error(r.error.message);
    expect(r.value.issues[0]).toMatchObject({
      filePath: 'src/a.ts',
      creationDate: '2026-12-21T10:00:00.000Z',
    });
    expect(r.value.issues[1]).toMatchObject({ filePath: 'src/b.ts' });
    expect(r.value.issues[1]).not.toHaveProperty('type');
    expect(r.value.issues[1]).not.toHaveProperty('severity');
  });

  it('reads rules (cached), CE tasks and quality gates, mapped and raw', async () => {
    const { c, urls } = await client((u, res) => {
      if (u.pathname.endsWith('/rules/show'))
        return send(res, 200, {
          rule: { key: 'k', name: 'N', descriptionSections: [{ content: '<p>why</p>' }] },
        });
      if (u.pathname.endsWith('/ce/task'))
        return send(res, 200, { task: { status: 'SUCCESS', analysisId: 'an' } });
      send(res, 200, {
        projectStatus: {
          status: 'ERROR',
          conditions: [{ metricKey: 'new_bugs', status: 'ERROR', actualValue: '1', errorThreshold: '0' }],
        },
      });
    });
    await c.getRule('k');
    expect(await c.getRule('k')).toEqual({
      ok: true,
      value: { key: 'k', name: 'N', htmlDesc: '<p>why</p>' },
    });
    expect(urls).toHaveLength(1);
    expect(await c.getCeTask('1')).toEqual({ ok: true, value: { status: 'SUCCESS', analysisId: 'an' } });
    expect(await c.getQualityGate({ analysisId: 'an' })).toMatchObject({
      value: { status: 'failed', sonarStatus: 'ERROR', conditions: [{ metric: 'new_bugs', actual: '1' }] },
    });
    // Deeraj's SonarAnalysis maps the raw status itself
    expect(await sonarAnalysisPort(c).getQualityGate({ pullRequest: '5', projectKey: 'pk' })).toMatchObject({
      value: { status: 'ERROR', conditions: [{ metricKey: 'new_bugs' }] },
    });
    expect(Object.fromEntries(urls.at(-1)?.searchParams ?? [])).toEqual({
      projectKey: 'pk',
      pullRequest: '5',
    });
  });
});
