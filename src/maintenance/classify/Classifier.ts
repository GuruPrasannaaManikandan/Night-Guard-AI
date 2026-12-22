/** F09: rule table of doc 02 §4.1. Source values are copied verbatim; nothing is guessed. */
import type { IssueCategory, MaintenanceIssue, SonarIssue } from '../../contracts/maintenance.js';

const BY_TYPE: Record<NonNullable<SonarIssue['type']>, IssueCategory> = {
  BUG: 'bug',
  VULNERABILITY: 'vulnerability',
  CODE_SMELL: 'code_smell',
  SECURITY_HOTSPOT: 'security_hotspot',
};
/** Most severe first, so an issue with several impacts takes the most cautious category. */
const BY_QUALITY: [string, IssueCategory][] = [
  ['SECURITY', 'vulnerability'],
  ['RELIABILITY', 'bug'],
  ['MAINTAINABILITY', 'code_smell'],
];

export function classify(issue: SonarIssue): MaintenanceIssue {
  let category: IssueCategory = 'unknown';
  const notes: string[] = [];
  if (issue.type) category = BY_TYPE[issue.type];
  else {
    const hit = BY_QUALITY.find(([q]) => issue.impacts?.some((i) => i.softwareQuality === q));
    if (hit) {
      category = hit[1];
      notes.push('derived from impacts');
    } else notes.push('type and impacts missing');
  }
  if (!issue.severity) notes.push('severity missing');
  return {
    issueId: `sonar:${issue.key}`,
    source: 'sonarqube',
    category,
    ...(issue.type ? { sourceType: issue.type } : {}),
    ...(issue.severity ? { sourceSeverity: issue.severity } : {}),
    ...(notes.length ? { classificationNote: notes.join('; ') } : {}),
    ...(issue.filePath ? { filePath: issue.filePath } : {}),
    ...(issue.line !== undefined ? { line: issue.line } : {}),
    rule: issue.rule,
    message: issue.message,
    raw: issue,
  };
}

export type Severity = NonNullable<SonarIssue['severity']>;
const LEGACY: readonly Severity[] = ['BLOCKER', 'CRITICAL', 'MAJOR', 'MINOR', 'INFO'];
const FROM_IMPACT: Record<string, Severity> = {
  BLOCKER: 'BLOCKER',
  HIGH: 'CRITICAL',
  MEDIUM: 'MAJOR',
  LOW: 'MINOR',
  INFO: 'INFO',
};

/** Severity used for risk and ranking: the source severity, else the worst MQR impact, else undefined. */
export function effectiveSeverity(issue: MaintenanceIssue): Severity | undefined {
  const own = LEGACY.find((s) => s === issue.sourceSeverity);
  if (own) return own;
  const impacts = (issue.raw as Partial<SonarIssue>).impacts;
  if (!Array.isArray(impacts)) return undefined;
  const mapped = impacts.map((i) => FROM_IMPACT[i.severity]);
  return LEGACY.find((s) => mapped.includes(s));
}
