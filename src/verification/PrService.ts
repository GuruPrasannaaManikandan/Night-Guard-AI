import { err, ngError, ok, type Result } from '../contracts/common.js';
import type { RunState } from '../contracts/persistence.js';
import type { Task } from '../contracts/tasks.js';
import type { PullRequestRecord, PullRequestRef, VerificationResult } from '../contracts/verification.js';
import { opKeys, type IdempotencyLedger } from '../persistence/IdempotencyLedger.js';

/** Port to Agneay's GitHubAdapter. */
export interface GitHubPort {
  findPullRequestByHead(branch: string): Promise<PullRequestRecord | null>;
  createPullRequest(p: { head: string; base: string; title: string; body: string; draft: boolean }): Promise<Result<{ number: number; url: string; createdAt: string }>>;
}

const COMPONENT = 'verification/PrService';

export function renderPrBody(task: Task, v: VerificationResult): string {
  const e = v.evidence;
  const row = (k: string, s: string, extra = '') => `| ${k} | ${s} | ${extra} |`;
  return [
    `NightGuard AI repair for \`${task.issueId}\`: ${task.title}`, '',
    '| Check | Result | Details |', '|---|---|---|',
    row('Isolation', e.isolation.verified ? 'passed' : 'failed', `default branch ${e.isolation.defaultBranchShaAfter.slice(0, 7)}`),
    row('Build', e.build.status, e.build.reason ?? ''),
    row('Unit tests', e.tests.status, e.tests.summary ? `${e.tests.summary.passed} passed / ${e.tests.summary.failed} failed` : ''),
    row('Regression', e.regression.status, e.regression.newFailures.length ? `new failures: ${e.regression.newFailures.join(', ')}` : 'no new failures'),
    row('Static analysis', e.analysis.status, e.analysis.dashboardUrl ?? ''),
    row('Quality gate', e.qualityGate.status, e.qualityGate.sonarStatus ?? ''),
    row('Issue resolved', e.issueResolution.resolved, e.issueResolution.evidence),
    '', `Revision: \`${v.revision}\``, '', `<!-- nightguard:task=${task.taskId} run=${task.runId} -->`,
  ].join('\n');
}

/** F62 — draft PR for an accepted task, deduped via ledger → GitHub → create. */
export class PrService {
  constructor(private readonly gh: GitHubPort, private readonly ledger: IdempotencyLedger, private readonly opts: { defaultBranch: string; draft?: boolean; titleFor: (t: Task) => string }) {}

  async createForAcceptedTask(task: Task, state: RunState): Promise<Result<PullRequestRef>> {
    const v = task.lastExecutionId ? state.verifications?.[task.lastExecutionId] : undefined;
    if (task.state !== 'accepted' || v?.decision !== 'accepted' || !task.workspace) {
      return err(ngError('ILLEGAL_STATE', 'state', `PR requires accepted task with persisted accepted VerificationResult (state=${task.state}, decision=${v?.decision ?? 'none'})`,
        { component: COMPONENT, operation: 'createForAcceptedTask', taskId: task.taskId }));
    }
    const branch = task.workspace.branch;
    const key = opKeys.pr(branch);
    const prev = (await this.ledger.get(key)) as PullRequestRef | undefined;
    if (prev) return ok({ ...prev, reused: true });
    const existing = await this.gh.findPullRequestByHead(branch);
    if (existing && (existing.body === undefined || existing.body.includes(`nightguard:task=${task.taskId}`))) {
      const ref: PullRequestRef = { number: existing.number, url: `#${existing.number}`, head: existing.head, base: existing.base, draft: existing.draft, createdAt: existing.updatedAt, reused: true };
      await this.ledger.record(key, ref);
      return ok(ref);
    }
    const r = await this.gh.createPullRequest({ head: branch, base: this.opts.defaultBranch, title: this.opts.titleFor(task), body: renderPrBody(task, v), draft: this.opts.draft ?? true });
    if (!r.ok) return err({ ...r.error, code: 'PR_CREATE_FAILED', retryable: true });
    const ref: PullRequestRef = { number: r.value.number, url: r.value.url, head: branch, base: this.opts.defaultBranch, draft: this.opts.draft ?? true, createdAt: r.value.createdAt, reused: false };
    await this.ledger.record(key, ref);
    return ok(ref);
  }
}
