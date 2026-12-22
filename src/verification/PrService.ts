/**
 * PrService — doc 03 §2.5, F62. Creates a DRAFT PR for an accepted task. Does NOT commit or push: the engine's
 * PublishStage calls WorkspaceManager.commit + push first (OMEGA_INTEGRATION_NOTES I4).
 * Dedupe: ledger `pr:<branch>` → GitHub findPullRequestByHead → create.
 */
import type { Result, RunId } from '../contracts/common.js';
import type { EventBus } from '../contracts/events.js';
import type { Task } from '../contracts/tasks.js';
import type { PullRequestRecord, PullRequestRef, VerificationResult } from '../contracts/verification.js';
import { fail, makeError, ok } from '../core/errors.js';
import type { IdempotencyLedger } from '../persistence/IdempotencyLedger.js';
import { opKeys } from '../persistence/IdempotencyLedger.js';
import { verificationArtifactPath } from './artifacts.js';

const C = 'verification/PrService';

/**
 * Port = the subset of Agneay's GitHubAdapter (src/integrations/github/GitHubAdapter.ts) used here, with his exact
 * shapes: pass the adapter itself. `body` on the found PR is needed for the explicit marker check; Agneay's
 * adapter should include `body: match.body ?? ''` (contract proposal: PullRequestRecord.body?).
 */
export interface GitHubPort {
  findPullRequestByHead(branch: string): Promise<Result<(PullRequestRecord & { body?: string }) | null>>;
  createPullRequest(input: {
    head: string;
    base: string;
    title: string;
    body: string;
    draft: boolean;
  }): Promise<Result<PullRequestRef>>;
}

/** The dedupe marker. A PR counts as NightGuard's for this task only if its body contains it. */
export const prMarker = (taskId: string): string => `<!-- nightguard:task=${taskId} `;
export const hasMarker = (body: string | undefined, taskId: string): boolean =>
  typeof body === 'string' && body.includes(prMarker(taskId));
/** Canonical web URL of a PR: https://github.com/<owner>/<repo>/pull/<n>. */
export const prUrl = (repoHtmlUrl: string, n: number): string =>
  `${repoHtmlUrl.replace(/\/+$/, '')}/pull/${n}`;

export function renderPrBody(task: Task, v: VerificationResult): string {
  const e = v.evidence;
  const row = (k: string, s: string, extra = '') => `| ${k} | ${s} | ${extra} |`;
  return [
    `NightGuard AI repair for \`${task.issueId}\`: ${task.title}`,
    '',
    '| Check | Result | Details |',
    '|---|---|---|',
    row(
      'Isolation',
      e.isolation.verified ? 'passed' : 'failed',
      `default branch ${e.isolation.defaultBranchShaAfter.slice(0, 7)}`,
    ),
    row('Build', e.build.status, e.build.reason ?? ''),
    row(
      'Unit tests',
      e.tests.status,
      e.tests.summary ? `${e.tests.summary.passed} passed / ${e.tests.summary.failed} failed` : '',
    ),
    row(
      'Regression',
      e.regression.status,
      e.regression.newFailures.length
        ? `new failures: ${e.regression.newFailures.join(', ')}`
        : 'no new failures',
    ),
    row('Static analysis', e.analysis.status, e.analysis.dashboardUrl ?? ''),
    row('Quality gate', e.qualityGate.status, e.qualityGate.sonarStatus ?? ''),
    row('Issue resolved', e.issueResolution.resolved, e.issueResolution.evidence),
    '',
    `Revision: \`${v.revision}\``,
    '',
    `<!-- nightguard:task=${task.taskId} run=${task.runId} -->`,
  ].join('\n');
}

export interface PrServiceDeps {
  github: GitHubPort;
  ledger: IdempotencyLedger;
  bus: Pick<EventBus, 'emit'>;
  /** Reads the persisted VerificationResult (FileStateStore.readArtifact). */
  readArtifact<T>(runId: RunId, relPath: string): Promise<T | undefined>;
  defaultBranch: string;
  /** e.g. https://github.com/owner/repo (GitHubRepository.htmlUrl): used for canonical PR URLs. */
  repoHtmlUrl: string;
  draft?: boolean;
  titleFor?: (t: Task) => string;
}

export class PrService {
  constructor(private readonly d: PrServiceDeps) {}

  async createForAcceptedTask(task: Task, result: VerificationResult): Promise<Result<PullRequestRef>> {
    const runId = task.runId;
    const persisted = task.lastExecutionId
      ? await this.d.readArtifact<VerificationResult>(runId, verificationArtifactPath(task.lastExecutionId))
      : undefined;
    if (
      task.state !== 'accepted' ||
      result.decision !== 'accepted' ||
      persisted?.decision !== 'accepted' ||
      persisted.revision !== result.revision ||
      !task.workspace
    ) {
      return fail(
        makeError(
          'ILLEGAL_STATE',
          `PR requires an accepted task with a persisted accepted VerificationResult (state=${task.state}, persisted=${persisted?.decision ?? 'none'})`,
          C,
          'createForAcceptedTask',
          { runId, taskId: task.taskId },
        ),
      );
    }
    const branch = task.workspace.branch;
    const key = opKeys.pr(branch);
    const draft = this.d.draft ?? true;
    const prev = (await this.d.ledger.get(key)) as PullRequestRef | undefined;
    if (prev) return this.done(runId, task, { ...prev, reused: true });
    const found = await this.d.github.findPullRequestByHead(branch);
    if (!found.ok) return fail({ ...found.error, code: 'PR_CREATE_FAILED', retryable: true });
    const existing = found.value;
    if (existing) {
      if (!hasMarker(existing.body, task.taskId)) {
        // A PR already exists for our branch but we cannot prove it is ours: never reuse or duplicate it.
        return fail(
          makeError(
            'ILLEGAL_STATE',
            `PR #${existing.number} exists for ${branch} without the nightguard:task=${task.taskId} marker`,
            C,
            'createForAcceptedTask',
            {
              runId,
              taskId: task.taskId,
              details: { number: existing.number, bodyAvailable: existing.body !== undefined },
            },
          ),
        );
      }
      const ref: PullRequestRef = {
        number: existing.number,
        url: prUrl(this.d.repoHtmlUrl, existing.number),
        head: existing.head,
        base: existing.base,
        draft: existing.draft,
        createdAt: existing.updatedAt,
        reused: true,
      };
      await this.d.ledger.record(key, ref);
      return this.done(runId, task, ref);
    }
    const title = this.d.titleFor?.(task) ?? `NightGuard: ${task.title}`;
    const r = await this.d.github.createPullRequest({
      head: branch,
      base: this.d.defaultBranch,
      title,
      body: renderPrBody(task, result),
      draft,
    });
    if (!r.ok) {
      const error = { ...r.error, code: 'PR_CREATE_FAILED' as const, retryable: true };
      await this.d.bus.emit({
        runId,
        type: 'pr.failed',
        taskId: task.taskId,
        status: 'failed',
        error,
        data: {},
      });
      return fail(error);
    }
    const ref: PullRequestRef = {
      ...r.value,
      url: r.value.url || prUrl(this.d.repoHtmlUrl, r.value.number),
      reused: false,
    };
    await this.d.ledger.record(key, ref);
    return this.done(runId, task, ref);
  }

  private async done(runId: RunId, task: Task, ref: PullRequestRef): Promise<Result<PullRequestRef>> {
    await this.d.bus.emit({
      runId,
      type: ref.reused ? 'pr.reused' : 'pr.created',
      taskId: task.taskId,
      status: 'info',
      data: { number: ref.number, url: ref.url },
    });
    return ok(ref);
  }
}
