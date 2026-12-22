/**
 * F07, F08 live (NG_IT_SONAR=1) against the team's SonarQube Cloud project. Needs SONAR_TOKEN,
 * NG_SONAR_ORGANIZATION and NG_SONAR_PROJECT_KEY.
 */
import { describe, expect, it } from 'vitest';
import { HttpSonarClient } from '../../src/integrations/sonarqube/index.js';

const env = process.env;
const baseUrl = env.NG_SONAR_BASE_URL ?? 'https://sonarcloud.io';
const organization = env.NG_SONAR_ORGANIZATION ?? '';
const projectKey = env.NG_SONAR_PROJECT_KEY ?? '';
const token = env.SONAR_TOKEN ?? '';
const make = (o: { token?: string; projectKey?: string } = {}) =>
  new HttpSonarClient({
    config: { baseUrl, organization, projectKey: o.projectKey ?? projectKey },
    token: o.token ?? token,
  });

describe.runIf(env.NG_IT_SONAR === '1')('SonarQube Cloud (live)', () => {
  it('F07: returns the configured project; a bad token and a bad key fail distinctly', async () => {
    expect(await make().validateAuth()).toEqual({ ok: true, value: { valid: true } });
    const p = await make().getProject();
    expect(p.ok && p.value.key).toBe(projectKey);
    const bad = await make({ token: 'squ_invalid' }).getProject();
    expect(!bad.ok && bad.error.code).toBe('SONAR_AUTH_FAILED');
    const none = await make({ projectKey: `${projectKey}-does-not-exist` }).getProject();
    expect(!none.ok && ['SONAR_PROJECT_NOT_FOUND', 'SONAR_FORBIDDEN']).toContain(!none.ok && none.error.code);
    expect(JSON.stringify([bad, none])).not.toContain(token);
  }, 60_000);

  it('F08: the issue keys equal the raw API answer', async () => {
    const mine = await make().searchIssues({});
    if (!mine.ok) throw new Error(mine.error.message);
    const raw = new Set<string>();
    for (let p = 1; ; p++) {
      const q = new URLSearchParams({
        componentKeys: projectKey,
        organization,
        resolved: 'false',
        ps: '100',
        p: `${p}`,
      });
      const res = await fetch(`${baseUrl}/api/issues/search?${q}`, {
        headers: { authorization: `Bearer ${token}` },
      });
      const body = (await res.json()) as {
        total: number;
        issues: { key: string; type?: string; impacts?: unknown[] }[];
      };
      body.issues.forEach((i) => raw.add(i.key));
      // V-SQ-03: shows whether the project reports `type` / `severity`, `impacts`, or both
      if (p === 1) console.log('fields:', Object.keys(body.issues[0] ?? {}).join(', '));
      if (body.issues.length === 0 || p * 100 >= body.total) break;
    }
    expect(mine.value.issues.map((i) => i.key).sort()).toEqual([...raw].sort());
    expect(mine.value.meta).toMatchObject({ complete: true, fetched: raw.size, total: raw.size });
    console.log(`issues: ${raw.size}`);
  }, 120_000);
});
