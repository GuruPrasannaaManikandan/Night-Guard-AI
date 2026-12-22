import { describe, expect, it, vi } from 'vitest';
import type { RepositoryContext } from '../../src/contracts/index.js';
import {
  mapCheckRunStatus,
  OctokitGitHubAdapter,
  parseGitHubRemote,
  type OctokitLike,
} from '../../src/integrations/github/GitHubAdapter.js';
import { Redactor } from '../../src/logging/Redactor.js';

function createFakeOctokit(overrides?: Partial<OctokitLike['rest']>): OctokitLike {
  return {
    rest: {
      repos: {
        get: vi.fn().mockResolvedValue({
          data: {
            owner: { login: 'acme' },
            name: 'demo',
            full_name: 'acme/demo',
            default_branch: 'main',
            private: false,
            html_url: 'https://github.com/acme/demo',
            permissions: { push: true, pull: true },
          },
        }),
      },
      pulls: {
        list: vi.fn().mockResolvedValue({ data: [] }),
        get: vi.fn().mockResolvedValue({
          data: { number: 10, head: { ref: 'nightguard/ng-1/sonar-abc' }, draft: true, state: 'open' },
        }),
        create: vi.fn().mockResolvedValue({
          data: {
            number: 42,
            html_url: 'https://github.com/acme/demo/pull/42',
            head: { ref: 'nightguard/ng-1/sonar-abc' },
            base: { ref: 'main' },
            draft: true,
            created_at: '2026-12-22T01:00:00.000Z',
          },
        }),
        update: vi.fn().mockResolvedValue({ data: {} }),
      },
      checks: {
        listForRef: vi.fn().mockResolvedValue({
          data: {
            check_runs: [
              {
                id: 1,
                name: 'build',
                status: 'completed',
                conclusion: 'success',
                details_url: 'https://example/1',
              },
              {
                id: 2,
                name: 'test',
                status: 'completed',
                conclusion: 'failure',
                details_url: 'https://example/2',
              },
              {
                id: 3,
                name: 'lint',
                status: 'in_progress',
                conclusion: null,
                details_url: 'https://example/3',
              },
            ],
          },
        }),
      },
      actions: {
        downloadJobLogsForWorkflowRun: vi.fn().mockResolvedValue({
          data: 'line 1\n##[error]Test failed with secret ghp_abcdefghijklmnopqrstuvwxyz1234',
        }),
      },
      ...overrides,
    },
  };
}

const baseCtx: RepositoryContext = {
  repositoryId: '1234567890ab',
  rootPath: '/tmp/demo',
  gitDir: '/tmp/demo/.git',
  remotes: [{ name: 'origin', url: 'https://github.com/acme/demo.git' }],
  connectedAt: '2026-12-22T01:00:00.000Z',
};

describe('F02 & F16-F18 — GitHubAdapter', () => {
  it('parses HTTPS and SSH GitHub remote URLs and rejects non-GitHub URLs', () => {
    expect(parseGitHubRemote('https://github.com/org/repo.git')).toEqual({ owner: 'org', repo: 'repo' });
    expect(parseGitHubRemote('https://github.com/org/repo')).toEqual({ owner: 'org', repo: 'repo' });
    expect(parseGitHubRemote('git@github.com:org/repo.git')).toEqual({ owner: 'org', repo: 'repo' });
    expect(parseGitHubRemote('git@github.com:org/repo')).toEqual({ owner: 'org', repo: 'repo' });
    expect(parseGitHubRemote('https://gitlab.com/org/repo.git')).toBeNull();
  });

  it('retrieves repository metadata and push permission', async () => {
    const octokit = createFakeOctokit();
    const adapter = new OctokitGitHubAdapter({ token: 'ghp_secretvalue1234567890abcd', octokit });

    const repoRes = await adapter.getRepository(baseCtx);
    expect(repoRes.ok).toBe(true);
    if (!repoRes.ok) return;
    expect(repoRes.value.fullName).toBe('acme/demo');
    expect(repoRes.value.defaultBranch).toBe('main');

    const pushRes = await adapter.checkPushPermission();
    expect(pushRes.ok).toBe(true);
    if (!pushRes.ok) return;
    expect(pushRes.value.push).toBe(true);
  });

  it('findPullRequestByHead preserves PR body marker and prefers open PR over closed PR', async () => {
    const markerBody = 'Verification passed.\n<!-- nightguard:task=t-0123456789abcdef -->';
    const octokit = createFakeOctokit({
      pulls: {
        list: vi.fn().mockResolvedValue({
          data: [
            {
              number: 11,
              title: 'Old closed attempt',
              body: 'old closed body',
              head: { ref: 'nightguard/ng-1/sonar-01234567', sha: 'sha-old' },
              base: { ref: 'main' },
              user: { login: 'bot' },
              state: 'closed',
              draft: true,
              merged_at: null,
              updated_at: '2026-12-22T01:00:00.000Z',
              html_url: 'https://github.com/acme/demo/pull/11',
              created_at: '2026-12-22T01:00:00.000Z',
            },
            {
              number: 12,
              title: 'Active NightGuard PR',
              body: markerBody,
              head: { ref: 'nightguard/ng-1/sonar-01234567', sha: 'sha-new' },
              base: { ref: 'main' },
              user: { login: 'bot' },
              state: 'open',
              draft: true,
              merged_at: null,
              updated_at: '2026-12-22T01:05:00.000Z',
              html_url: 'https://github.com/acme/demo/pull/12',
              created_at: '2026-12-22T01:05:00.000Z',
            },
          ],
        }),
        get: vi.fn(),
        create: vi.fn(),
        update: vi.fn(),
      },
    });

    const adapter = new OctokitGitHubAdapter({ owner: 'acme', repo: 'demo', octokit });
    const res = await adapter.findPullRequestByHead('nightguard/ng-1/sonar-01234567');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value).not.toBeNull();
    expect(res.value?.number).toBe(12);
    expect(res.value?.state).toBe('open');
    expect(res.value?.body).toBe(markerBody);
  });

  it('returns GITHUB_NO_REMOTE when origin remote is missing or non-GitHub', async () => {
    const adapter = new OctokitGitHubAdapter({ octokit: createFakeOctokit() });
    const res = await adapter.getRepository({ ...baseCtx, remotes: [] });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('GITHUB_NO_REMOTE');
  });

  it('maps 401, 403, 403 rate-limit, 404, and 5xx to distinct error codes and never leaks token', async () => {
    const fakeToken = 'ghp_supersecret1234567890abcdef';
    const redactor = new Redactor({ env: {}, extraSecrets: [fakeToken] });

    const cases: Array<{ err: unknown; expected: string }> = [
      { err: { status: 401, message: `Bad credentials ${fakeToken}` }, expected: 'GITHUB_AUTH_FAILED' },
      { err: { status: 403, message: 'Forbidden', response: { headers: {} } }, expected: 'GITHUB_FORBIDDEN' },
      {
        err: {
          status: 403,
          message: 'API rate limit',
          response: { headers: { 'x-ratelimit-remaining': '0' } },
        },
        expected: 'GITHUB_RATE_LIMITED',
      },
      { err: { status: 404, message: 'Not Found' }, expected: 'GITHUB_NOT_FOUND' },
      { err: { status: 503, message: 'Service Unavailable' }, expected: 'GITHUB_UNAVAILABLE' },
    ];

    for (const c of cases) {
      const octokit = createFakeOctokit({
        repos: { get: vi.fn().mockRejectedValue(c.err) },
      });
      const adapter = new OctokitGitHubAdapter({ token: fakeToken, octokit, redactor });
      const res = await adapter.getRepository(baseCtx);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe(c.expected);
        expect(res.error.message).not.toContain(fakeToken);
      }
    }
  });

  it('refuses to close a PR whose head does not start with nightguard/', async () => {
    const octokit = createFakeOctokit({
      pulls: {
        list: vi.fn(),
        create: vi.fn(),
        get: vi.fn().mockResolvedValue({
          data: { number: 7, head: { ref: 'feature/human-work' }, draft: false, state: 'open' },
        }),
        update: vi.fn(),
      },
    });
    const adapter = new OctokitGitHubAdapter({ owner: 'acme', repo: 'demo', octokit });
    const res = await adapter.closePullRequest(7);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe('GITHUB_FORBIDDEN');
      expect(res.error.category).toBe('permission'); // the category comes from the shared catalogue
    }
    expect(octokit.rest.pulls.update).not.toHaveBeenCalled();
  });

  it('maps check-run statuses accurately (F17) and redacts job logs (F18)', async () => {
    expect(mapCheckRunStatus('in_progress', null)).toBe('pending');
    expect(mapCheckRunStatus('queued', null)).toBe('pending');
    expect(mapCheckRunStatus('completed', 'success')).toBe('success');
    expect(mapCheckRunStatus('completed', 'neutral')).toBe('success');
    expect(mapCheckRunStatus('completed', 'failure')).toBe('failure');
    expect(mapCheckRunStatus('completed', 'timed_out')).toBe('failure');
    expect(mapCheckRunStatus('completed', 'action_required')).toBe('failure');
    expect(mapCheckRunStatus('completed', 'cancelled')).toBe('cancelled');
    expect(mapCheckRunStatus('completed', 'skipped')).toBe('skipped');
    expect(mapCheckRunStatus('completed', 'stale')).toBe('unknown');

    const adapter = new OctokitGitHubAdapter({ owner: 'acme', repo: 'demo', octokit: createFakeOctokit() });
    const checksRes = await adapter.getChecks('sha123');
    expect(checksRes.ok).toBe(true);
    if (checksRes.ok) {
      expect(checksRes.value.map((c) => [c.name, c.status])).toEqual([
        ['build', 'success'],
        ['test', 'failure'],
        ['lint', 'pending'],
      ]);
    }

    const logRes = await adapter.getJobLog(99);
    expect(logRes.ok).toBe(true);
    if (logRes.ok) {
      expect(logRes.value).toContain('[REDACTED]');
      expect(logRes.value).not.toContain('ghp_');
    }
  });

  it("returns a found pull request with its body, and GitHub's times in the contract's format", async () => {
    const octokit = createFakeOctokit();
    vi.mocked(octokit.rest.pulls.list).mockResolvedValue({
      data: [
        {
          number: 7,
          title: 'NightGuard: fix',
          body: '<!-- nightguard:task=t-1 -->',
          html_url: 'https://github.com/acme/demo/pull/7',
          state: 'open',
          draft: true,
          user: { login: 'bot' },
          head: { ref: 'nightguard/ng-1/sonar-abc', sha: 'f'.repeat(40) },
          base: { ref: 'main' },
          created_at: '2026-12-22T01:00:00Z', // GitHub sends no milliseconds
          updated_at: '2026-12-22T01:00:00Z',
        },
      ],
    });
    const adapter = new OctokitGitHubAdapter({ owner: 'acme', repo: 'demo', octokit });
    const found = await adapter.findPullRequestByHead('nightguard/ng-1/sonar-abc');
    expect(found.ok && found.value).toMatchObject({
      number: 7,
      body: '<!-- nightguard:task=t-1 -->',
      updatedAt: '2026-12-22T01:00:00.000Z',
    });
  });
});
