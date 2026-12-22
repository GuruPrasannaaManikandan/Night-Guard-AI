import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { OctokitGitHubAdapter } from '../../src/integrations/github/GitHubAdapter.js';
import { LocalRepositoryAdapter } from '../../src/repository/RepositoryAdapter.js';

const LIVE = process.env['NG_IT_GITHUB'] === '1';

describe.skipIf(!LIVE)('F02 Live Integration — GitHubAdapter (NG_IT_GITHUB=1)', () => {
  it('fetches repository metadata with valid GITHUB_TOKEN and rejects invalid token with GITHUB_AUTH_FAILED', async () => {
    const repoAdapter = new LocalRepositoryAdapter();
    const ctxRes = await repoAdapter.connect(resolve(process.cwd()));
    expect(ctxRes.ok).toBe(true);
    if (!ctxRes.ok) return;

    const gh = new OctokitGitHubAdapter({ token: process.env['GITHUB_TOKEN'] });
    const repoRes = await gh.getRepository(ctxRes.value);
    expect(repoRes.ok).toBe(true);
    if (repoRes.ok) {
      expect(repoRes.value.owner).toBeTruthy();
      expect(repoRes.value.name).toBeTruthy();
      expect(repoRes.value.defaultBranch).toBeTruthy();
    }

    const badToken = 'ghp_invalidtoken00000000000000000000';
    const badGh = new OctokitGitHubAdapter({ token: badToken });
    const badRes = await badGh.getRepository(ctxRes.value);
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) {
      expect(badRes.error.code).toBe('GITHUB_AUTH_FAILED');
      expect(badRes.error.message).not.toContain(badToken);
    }

    const noRemoteRes = await gh.getRepository({ ...ctxRes.value, remotes: [] });
    expect(noRemoteRes.ok).toBe(false);
    if (!noRemoteRes.ok) {
      expect(noRemoteRes.error.code).toBe('GITHUB_NO_REMOTE');
    }
  });
});
