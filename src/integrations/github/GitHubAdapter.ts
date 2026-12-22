import { retry } from '@octokit/plugin-retry';
import { throttling } from '@octokit/plugin-throttling';
import { Octokit } from '@octokit/rest';
import type {
  CheckResult,
  ErrorCode,
  GitHubRepository,
  ISODateTime,
  NightGuardError,
  PullRequestRecord,
  PullRequestRef,
  RepositoryContext,
  Result,
} from '../../contracts/index.js';
import { fail, makeError, ok } from '../../core/errors.js';
import { defaultRedactor, type Redactor } from '../../logging/Redactor.js';

const NightGuardOctokit = Octokit.plugin(throttling, retry);

export interface CreatePullRequestInput {
  head: string;
  base: string;
  title: string;
  body: string;
  draft: boolean;
}

export interface GitHubAdapter {
  getRepository(ctx: RepositoryContext): Promise<Result<GitHubRepository>>;
  checkPushPermission(): Promise<Result<{ push: boolean }>>;
  findPullRequestByHead(branch: string): Promise<Result<PullRequestRecord | null>>;
  createPullRequest(input: CreatePullRequestInput): Promise<Result<PullRequestRef>>;
  closePullRequest(number: number): Promise<Result<void>>;
  listPullRequests(q: {
    state: 'open' | 'closed' | 'all';
    since?: ISODateTime;
  }): Promise<Result<PullRequestRecord[]>>;
  getChecks(ref: string): Promise<Result<CheckResult[]>>;
  getJobLog(jobId: number): Promise<Result<string>>;
}

export interface GitHubAdapterOptions {
  token?: string;
  /** API address; default `GITHUB_API_URL` (the variable GitHub Actions sets), else api.github.com. */
  baseUrl?: string;
  owner?: string;
  repo?: string;
  octokit?: OctokitLike;
  redactor?: Redactor;
}

/** Minimal Octokit surface used by GitHubAdapter (allows clean test injection). */
export interface OctokitLike {
  rest: {
    repos: {
      get(params: { owner: string; repo: string }): Promise<{
        data: {
          owner: { login: string };
          name: string;
          full_name: string;
          default_branch: string;
          private: boolean;
          html_url: string;
          permissions?: {
            admin?: boolean;
            maintain?: boolean;
            push?: boolean;
            triage?: boolean;
            pull?: boolean;
          };
        };
      }>;
    };
    pulls: {
      list(params: {
        owner: string;
        repo: string;
        head?: string;
        state?: 'open' | 'closed' | 'all';
        sort?: 'created' | 'updated' | 'popularity' | 'long-running';
        direction?: 'asc' | 'desc';
        per_page?: number;
      }): Promise<{
        data: Array<{
          number: number;
          title: string;
          head: { ref: string; sha: string };
          base: { ref: string };
          user: { login: string } | null;
          state: string;
          draft?: boolean;
          merged_at?: string | null;
          updated_at: string;
          html_url: string;
          created_at: string;
          body?: string | null;
        }>;
      }>;
      get(params: { owner: string; repo: string; pull_number: number }): Promise<{
        data: {
          number: number;
          head: { ref: string };
          draft?: boolean;
          state: string;
        };
      }>;
      create(params: {
        owner: string;
        repo: string;
        head: string;
        base: string;
        title: string;
        body: string;
        draft: boolean;
      }): Promise<{
        data: {
          number: number;
          html_url: string;
          head: { ref: string };
          base: { ref: string };
          draft?: boolean;
          created_at: string;
        };
      }>;
      update(params: {
        owner: string;
        repo: string;
        pull_number: number;
        state: 'closed' | 'open';
      }): Promise<unknown>;
    };
    checks: {
      listForRef(params: { owner: string; repo: string; ref: string; per_page?: number }): Promise<{
        data: {
          check_runs: Array<{
            id: number;
            name: string;
            status: string;
            conclusion: string | null;
            details_url?: string | null;
            html_url?: string | null;
          }>;
        };
      }>;
    };
    actions: {
      downloadJobLogsForWorkflowRun(params: {
        owner: string;
        repo: string;
        job_id: number;
      }): Promise<{ data: unknown }>;
    };
  };
}

export function parseGitHubRemote(remoteUrl: string): { owner: string; repo: string } | null {
  const trimmed = remoteUrl.trim();

  // HTTPS: https://github.com/owner/repo(.git)
  const httpsMatch = trimmed.match(
    /^https?:\/\/(?:[^@/\s]+@)?github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i,
  );
  if (httpsMatch?.[1] && httpsMatch[2]) {
    return { owner: httpsMatch[1], repo: httpsMatch[2] };
  }

  // SSH: git@github.com:owner/repo(.git) or ssh://git@github.com/owner/repo(.git)
  const sshMatch = trimmed.match(
    /^(?:git@github\.com:|ssh:\/\/git@github\.com\/)([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i,
  );
  if (sshMatch?.[1] && sshMatch[2]) {
    return { owner: sshMatch[1], repo: sshMatch[2] };
  }

  return null;
}

export function mapCheckRunStatus(
  status: string,
  conclusion: string | null | undefined,
): CheckResult['status'] {
  if (status !== 'completed') {
    return 'pending';
  }
  switch (conclusion) {
    case 'success':
    case 'neutral':
      return 'success';
    case 'failure':
    case 'timed_out':
    case 'action_required':
      return 'failure';
    case 'cancelled':
      return 'cancelled';
    case 'skipped':
      return 'skipped';
    default:
      return 'unknown';
  }
}

interface HttpLikeError {
  status?: number;
  message?: string;
  response?: {
    status?: number;
    headers?: Record<string, string | number | undefined>;
  };
}

export function mapGitHubError(
  error: unknown,
  operation: string,
  redactor: Redactor,
  permissionHint?: string,
): NightGuardError {
  const e = (error ?? {}) as HttpLikeError;
  const status = e.status ?? e.response?.status;
  const headers = e.response?.headers ?? {};
  const rateLimitRemaining = headers['x-ratelimit-remaining'] ?? headers['X-RateLimit-Remaining'];
  const rawMessage = e.message ?? (error instanceof Error ? error.message : String(error));
  const safeMessage = redactor.redact(rawMessage);

  const limited =
    status === 429 ||
    (status === 403 && (String(rateLimitRemaining) === '0' || /rate limit/i.test(safeMessage)));
  const hint = permissionHint ? ` (ensure token has "${permissionHint}")` : '';
  const [code, what]: [ErrorCode, string] = limited
    ? ['GITHUB_RATE_LIMITED', `GitHub API rate limit exceeded (${status})`]
    : status === 401
      ? ['GITHUB_AUTH_FAILED', 'GitHub authentication failed (401)']
      : status === 403
        ? ['GITHUB_FORBIDDEN', `GitHub API forbidden (403)${hint}`]
        : status === 404
          ? ['GITHUB_NOT_FOUND', 'GitHub resource not found (404)']
          : ['GITHUB_UNAVAILABLE', `GitHub API unavailable${status ? ` (${status})` : ''}`];
  return makeError(code, redactor.redact(`${what}: ${safeMessage}`), 'integrations/github', operation, {
    details: {
      ...(status !== undefined ? { status } : {}),
      ...(permissionHint ? { permissionHint } : {}),
    },
  });
}

/** GitHub answers `2026-12-21T10:00:00Z`; every stored timestamp has milliseconds (matrix §6.4). */
const iso = (value: string): ISODateTime => new Date(value).toISOString();

function createDefaultOctokit(token: string | undefined, baseUrl: string | undefined): OctokitLike {
  const client = new NightGuardOctokit({
    auth: token,
    ...(baseUrl ? { baseUrl } : {}),
    userAgent: 'nightguard-ai',
    throttle: {
      onRateLimit: (_retryAfter: number, _options: unknown, _octokit: unknown, retryCount: number) => {
        return retryCount < 1;
      },
      onSecondaryRateLimit: (
        _retryAfter: number,
        _options: unknown,
        _octokit: unknown,
        retryCount: number,
      ) => {
        return retryCount < 1;
      },
    },
    retry: {
      doNotRetry: [400, 401, 403, 404, 422],
    },
  });
  return client as unknown as OctokitLike;
}

export class OctokitGitHubAdapter implements GitHubAdapter {
  private readonly octokit: OctokitLike;
  private readonly redactor: Redactor;
  private owner?: string;
  private repo?: string;
  private lastPermissions?: GitHubRepository['permissions'];

  constructor(options: GitHubAdapterOptions = {}) {
    const token = options.token ?? process.env['GITHUB_TOKEN'];
    this.redactor = options.redactor ?? defaultRedactor;
    if (token) {
      this.redactor.addSecret(token);
    }
    this.owner = options.owner;
    this.repo = options.repo;
    this.octokit =
      options.octokit ?? createDefaultOctokit(token, options.baseUrl ?? process.env['GITHUB_API_URL']);
  }

  private requireTarget(operation: string): Result<{ owner: string; repo: string }> {
    if (!this.owner || !this.repo) {
      return fail(
        makeError(
          'GITHUB_NO_REMOTE',
          'GitHub owner/repo not resolved yet. Call getRepository(ctx) or configure owner/repo first.',
          'integrations/github',
          operation,
        ),
      );
    }
    return ok({ owner: this.owner, repo: this.repo });
  }

  async getRepository(ctx: RepositoryContext): Promise<Result<GitHubRepository>> {
    const origin = ctx.remotes.find((r) => r.name === 'origin') ?? ctx.remotes[0];
    if (!origin) {
      return fail(
        makeError(
          'GITHUB_NO_REMOTE',
          `Repository at ${ctx.rootPath} has no Git remote configured.`,
          'integrations/github',
          'getRepository',
          { details: { rootPath: ctx.rootPath } },
        ),
      );
    }

    const parsed = parseGitHubRemote(origin.url);
    if (!parsed) {
      return fail(
        makeError(
          'GITHUB_NO_REMOTE',
          `Remote "${origin.name}" URL is not a recognized GitHub remote: ${this.redactor.redact(origin.url)}`,
          'integrations/github',
          'getRepository',
          { details: { remoteName: origin.name } },
        ),
      );
    }

    this.owner = parsed.owner;
    this.repo = parsed.repo;

    try {
      const { data } = await this.octokit.rest.repos.get({
        owner: parsed.owner,
        repo: parsed.repo,
      });

      this.lastPermissions = data.permissions;
      const ghRepo: GitHubRepository = {
        owner: data.owner.login,
        name: data.name,
        fullName: data.full_name,
        defaultBranch: data.default_branch,
        private: data.private,
        htmlUrl: data.html_url,
        ...(data.permissions ? { permissions: data.permissions } : {}),
      };
      return ok(ghRepo);
    } catch (e) {
      return fail(mapGitHubError(e, 'getRepository', this.redactor, 'Metadata: read'));
    }
  }

  async checkPushPermission(): Promise<Result<{ push: boolean }>> {
    const target = this.requireTarget('checkPushPermission');
    if (!target.ok) return target;

    if (this.lastPermissions && typeof this.lastPermissions.push === 'boolean') {
      return ok({ push: this.lastPermissions.push });
    }

    try {
      const { data } = await this.octokit.rest.repos.get(target.value);
      this.lastPermissions = data.permissions;
      return ok({ push: Boolean(data.permissions?.push) });
    } catch (e) {
      return fail(mapGitHubError(e, 'checkPushPermission', this.redactor, 'Contents: read & write'));
    }
  }

  async findPullRequestByHead(branch: string): Promise<Result<PullRequestRecord | null>> {
    const target = this.requireTarget('findPullRequestByHead');
    if (!target.ok) return target;

    try {
      const { data } = await this.octokit.rest.pulls.list({
        owner: target.value.owner,
        repo: target.value.repo,
        head: `${target.value.owner}:${branch}`,
        state: 'all',
        per_page: 10,
      });

      // A closed pull request of the same branch must not hide the open one.
      const match = data.find((p) => p.state === 'open') ?? data[0];
      if (!match) return ok(null);

      return ok({
        number: match.number,
        title: match.title,
        head: match.head.ref,
        base: match.base.ref,
        author: match.user?.login ?? 'unknown',
        state: match.merged_at ? 'merged' : match.state === 'open' ? 'open' : 'closed',
        draft: Boolean(match.draft),
        headSha: match.head.sha,
        updatedAt: iso(match.updated_at),
        body: match.body ?? '', // carries the marker PrService and recovery look for
      });
    } catch (e) {
      return fail(mapGitHubError(e, 'findPullRequestByHead', this.redactor, 'Pull requests: read'));
    }
  }

  async createPullRequest(input: CreatePullRequestInput): Promise<Result<PullRequestRef>> {
    const target = this.requireTarget('createPullRequest');
    if (!target.ok) return target;

    try {
      const { data } = await this.octokit.rest.pulls.create({
        owner: target.value.owner,
        repo: target.value.repo,
        head: input.head,
        base: input.base,
        title: this.redactor.redact(input.title),
        body: this.redactor.redact(input.body),
        draft: input.draft,
      });

      return ok({
        number: data.number,
        url: data.html_url,
        head: data.head.ref,
        base: data.base.ref,
        draft: Boolean(data.draft),
        createdAt: iso(data.created_at),
        reused: false,
      });
    } catch (e) {
      return fail(mapGitHubError(e, 'createPullRequest', this.redactor, 'Pull requests: write'));
    }
  }

  async closePullRequest(number: number): Promise<Result<void>> {
    const target = this.requireTarget('closePullRequest');
    if (!target.ok) return target;

    try {
      const { data: pr } = await this.octokit.rest.pulls.get({
        owner: target.value.owner,
        repo: target.value.repo,
        pull_number: number,
      });

      if (!pr.head.ref.startsWith('nightguard/')) {
        return fail(
          makeError(
            'GITHUB_FORBIDDEN',
            `Refusing to close PR #${number}: head branch "${pr.head.ref}" does not start with "nightguard/".`,
            'integrations/github',
            'closePullRequest',
            { details: { number, head: pr.head.ref, safetyViolation: true } },
          ),
        );
      }

      await this.octokit.rest.pulls.update({
        owner: target.value.owner,
        repo: target.value.repo,
        pull_number: number,
        state: 'closed',
      });

      return ok(undefined);
    } catch (e) {
      return fail(mapGitHubError(e, 'closePullRequest', this.redactor, 'Pull requests: write'));
    }
  }

  async listPullRequests(q: {
    state: 'open' | 'closed' | 'all';
    since?: ISODateTime;
  }): Promise<Result<PullRequestRecord[]>> {
    const target = this.requireTarget('listPullRequests');
    if (!target.ok) return target;

    try {
      const { data } = await this.octokit.rest.pulls.list({
        owner: target.value.owner,
        repo: target.value.repo,
        state: q.state,
        sort: 'updated',
        direction: 'desc',
        per_page: 100,
      });

      const sinceMs = q.since ? Date.parse(q.since) : undefined;
      const records: PullRequestRecord[] = data
        .map((pr): PullRequestRecord => ({
          number: pr.number,
          title: pr.title,
          body: pr.body ?? '',
          head: pr.head.ref,
          base: pr.base.ref,
          author: pr.user?.login ?? 'unknown',
          state: pr.merged_at ? 'merged' : pr.state === 'open' ? 'open' : 'closed',
          draft: Boolean(pr.draft),
          headSha: pr.head.sha,
          updatedAt: iso(pr.updated_at),
        }))
        .filter((pr) => (sinceMs !== undefined ? Date.parse(pr.updatedAt) >= sinceMs : true));

      return ok(records);
    } catch (e) {
      return fail(mapGitHubError(e, 'listPullRequests', this.redactor, 'Pull requests: read'));
    }
  }

  async getChecks(ref: string): Promise<Result<CheckResult[]>> {
    const target = this.requireTarget('getChecks');
    if (!target.ok) return target;

    try {
      const { data } = await this.octokit.rest.checks.listForRef({
        owner: target.value.owner,
        repo: target.value.repo,
        ref,
        per_page: 100,
      });

      const results: CheckResult[] = data.check_runs.map((run) => ({
        name: run.name,
        checkRunId: run.id,
        status: mapCheckRunStatus(run.status, run.conclusion),
        detailsUrl: run.details_url ?? run.html_url ?? undefined,
      }));

      return ok(results);
    } catch (e) {
      return fail(mapGitHubError(e, 'getChecks', this.redactor, 'Checks: read'));
    }
  }

  async getJobLog(jobId: number): Promise<Result<string>> {
    const target = this.requireTarget('getJobLog');
    if (!target.ok) return target;

    try {
      const { data } = await this.octokit.rest.actions.downloadJobLogsForWorkflowRun({
        owner: target.value.owner,
        repo: target.value.repo,
        job_id: jobId,
      });

      const text =
        typeof data === 'string' ? data : Buffer.isBuffer(data) ? data.toString('utf8') : String(data ?? '');
      return ok(this.redactor.redact(text));
    } catch (e) {
      return fail(mapGitHubError(e, 'getJobLog', this.redactor, 'Actions: read'));
    }
  }
}
