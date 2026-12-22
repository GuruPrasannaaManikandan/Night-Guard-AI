/** F08: retrieves the project's open issues, classifies them (F09) and applies `sonar.issueFilter`. */
import type { Result, RunId } from '../contracts/common.js';
import type { EventBus } from '../contracts/events.js';
import type { IssueCategory, MaintenanceIssue, RetrievalMeta } from '../contracts/maintenance.js';
import { ok } from '../core/errors.js';
import type { SonarClient } from '../integrations/sonarqube/index.js';
import { classify, effectiveSeverity } from './classify/Classifier.js';
import type { IssueService } from './types.js';

export interface IssueFilter {
  types: string[];
  severities: string[];
  rules: string[];
}
const TYPE_OF: Record<IssueCategory, string | undefined> = {
  bug: 'BUG',
  vulnerability: 'VULNERABILITY',
  code_smell: 'CODE_SMELL',
  security_hotspot: 'SECURITY_HOTSPOT',
  unknown: undefined,
};

export class SonarIssueService implements IssueService {
  constructor(
    private readonly d: {
      sonar: Pick<SonarClient, 'searchIssues'>;
      filter?: IssueFilter;
      runId?: RunId;
      bus?: Pick<EventBus, 'emit'>;
    },
  ) {}

  async discover(opts: {
    branch?: string;
  }): Promise<Result<{ issues: MaintenanceIssue[]; meta: RetrievalMeta }>> {
    const r = await this.d.sonar.searchIssues({
      resolved: false,
      ...(opts.branch ? { branch: opts.branch } : {}),
    });
    if (!r.ok) {
      await this.emit('failed', { total: 0, fetched: 0, complete: false }, r.error);
      return r;
    }
    const { meta } = r.value;
    // Filtered here, not by the API: `types` / `severities` do not cover issues that only carry MQR impacts.
    const issues = r.value.issues.map(classify).filter((i) => this.wanted(i));
    await this.emit('succeeded', {
      total: meta.total,
      fetched: meta.fetched,
      complete: meta.complete,
      selected: issues.length,
    });
    return ok({ issues, meta });
  }

  /** An empty filter list means "any". Issues with an unknown type or severity are kept for review. */
  private wanted(i: MaintenanceIssue): boolean {
    const f = this.d.filter;
    if (!f) return true;
    const pass = (list: string[], v: string | undefined) =>
      !list.length || v === undefined || list.includes(v);
    return (
      pass(f.types, TYPE_OF[i.category]) && pass(f.severities, effectiveSeverity(i)) && pass(f.rules, i.rule)
    );
  }

  private async emit(
    status: 'succeeded' | 'failed',
    data: Record<string, unknown>,
    error?: Parameters<EventBus['emit']>[0]['error'],
  ): Promise<void> {
    if (!this.d.bus || !this.d.runId) return;
    await this.d.bus.emit({
      runId: this.d.runId,
      type: 'sonar.issues_retrieved',
      status,
      data,
      ...(error ? { error } : {}),
    });
  }
}
