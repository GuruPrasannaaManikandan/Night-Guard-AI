/** F11: `4*severity + 3*(3 - riskRank) + 2*repairability - effortMinutes/30` (doc 02 §4.3). */
import type {
  MaintenanceIssue,
  PrioritisedIssue,
  RiskAssessment,
  SonarIssue,
} from '../contracts/maintenance.js';
import { effectiveSeverity } from './classify/Classifier.js';
import { DEFAULT_ALLOW_RULES } from './risk/rules.js';
import type { Prioritiser } from './types.js';

const SEVERITY = { BLOCKER: 5, CRITICAL: 4, MAJOR: 3, MINOR: 2, INFO: 1 } as const;
const RISK_RANK = { low: 0, medium: 1, high: 2, unknown: 3 } as const;

/** Sonar effort strings: `5min`, `1h30min`, `2d` (a day is 8 working hours). Unreadable counts as 0. */
export function effortMinutes(effort: string | undefined): number {
  const m = /^(?:(\d+)d)?\s*(?:(\d+)h)?\s*(?:(\d+)min)?$/.exec(effort?.trim() ?? '');
  return m ? Number(m[1] ?? 0) * 480 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0) : 0;
}

export class ScorePrioritiser implements Prioritiser {
  private readonly allow: ReadonlySet<string>;
  constructor(allowRules: readonly string[] = DEFAULT_ALLOW_RULES) {
    this.allow = new Set(allowRules);
  }

  /** Executable issues first, each queue by score; ties by issue key. */
  prioritise(items: { issue: MaintenanceIssue; risk: RiskAssessment }[]): PrioritisedIssue[] {
    return items
      .map(({ issue, risk }) => {
        const severity = effectiveSeverity(issue);
        const sev = severity ? SEVERITY[severity] : 0;
        const repairability = issue.rule && this.allow.has(issue.rule) ? 1 : 0;
        const minutes = effortMinutes((issue.raw as Partial<SonarIssue>).effort);
        const raw = 4 * sev + 3 * (3 - RISK_RANK[risk.level]) + 2 * repairability - minutes / 30;
        return {
          issueId: issue.issueId,
          score: Math.round(raw * 1000) / 1000,
          rank: 0,
          rationale:
            `severity ${severity ?? 'unknown'} (${sev}), risk ${risk.level}, ` +
            `${repairability ? 'allow-listed rule' : 'rule not allow-listed'}, effort ${minutes} min` +
            (risk.repairable ? '' : `; review only: ${risk.explanation}`),
          queue: risk.repairable ? ('executable' as const) : ('review_only' as const),
        };
      })
      .sort(
        (a, b) =>
          Number(a.queue === 'review_only') - Number(b.queue === 'review_only') ||
          b.score - a.score ||
          (a.issueId < b.issueId ? -1 : a.issueId > b.issueId ? 1 : 0),
      )
      .map((p, i) => ({ ...p, rank: i + 1 }));
  }
}
