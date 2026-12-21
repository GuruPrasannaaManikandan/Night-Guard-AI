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

/** Port to Agneay's GitHubAdapter. `body`/`url` are optional extensions used for the dedupe marker. */
export interface GitHubPort {
  findPullRequestByHead(
    branch: string,
  ): Promise<(PullRequestRecord & { body?: string; url?: string }) | null>;
  createPullRequest(p: {
    head: string;
    base: string;
    title: string;
    body: string;
    draft: boolean;
  }): Promise<Result<{ number: number; url: string; createdAt: string }>>;
}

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
    const existing = await this.d.github.findPullRequestByHead(branch);
    if (
      existing &&
      (existing.body === undefined || existing.body.includes(`nightguard:task=${task.taskId}`))
    ) {
      const ref: PullRequestRef = {
        number: existing.number,
        url: existing.url ?? `#${existing.number}`,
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
      number: r.value.number,
      url: r.value.url,
      head: branch,
      base: this.d.defaultBranch,
      draft,
      createdAt: r.value.createdAt,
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
