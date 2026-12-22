/**
 * F10: deterministic risk rules (doc 02 §4.2), evaluated in order; the first `blocks` factor decides.
 *
 * Every issue starts at `medium`. A bug, a very large file or a repository without tests raises it; an
 * allow-listed rule or detected tests lower it. BLOCKER is always `high`: nothing lowers it again.
 * Without tests an ordinary issue is therefore `high`, because acceptance requires passing tests.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { MaintenanceIssue, RiskAssessment, RiskLevel } from '../../contracts/maintenance.js';
import type { ScanResult } from '../../contracts/repository.js';
import { isSafeRelativePath, protectedMatcher } from '../../core/protectedPaths.js';
import { effectiveSeverity } from '../classify/Classifier.js';
import type { RiskAssessor } from '../types.js';
import { DEFAULT_ALLOW_RULES, LARGE_FILE_LINES, SOURCE_ROOT_NAMES } from './rules.js';

export interface RiskPolicy {
  protectedPaths?: readonly string[];
  allowRules?: readonly string[];
  /** `verification.testCommand`; used when the scan detected none. */
  testCommand?: string;
}
type Factor = RiskAssessment['factors'][number];
const LEVELS: readonly RiskLevel[] = ['low', 'medium', 'high'];

export class RuleRiskAssessor implements RiskAssessor {
  private readonly protectedBy: (path: string) => string | undefined;
  private readonly allow: ReadonlySet<string>;

  constructor(private readonly policy: RiskPolicy = {}) {
    this.protectedBy = protectedMatcher(policy.protectedPaths);
    this.allow = new Set(policy.allowRules ?? DEFAULT_ALLOW_RULES);
  }

  assess(issue: MaintenanceIssue, scan: ScanResult): RiskAssessment {
    const factors: Factor[] = [];
    const done = (level: RiskLevel, explanation: string): RiskAssessment => ({
      issueId: issue.issueId,
      level,
      repairable: (level === 'low' || level === 'medium') && !factors.some((f) => f.effect === 'blocks'),
      factors,
      explanation,
      assessedAt: new Date().toISOString(),
    });
    const block = (name: string, value: Factor['value'], level: RiskLevel, why: string) => {
      factors.push({ name, value, effect: 'blocks' });
      return done(level, `Needs human review: ${why}.`);
    };

    if (issue.category === 'vulnerability' || issue.category === 'security_hotspot') {
      return block(
        'category',
        issue.category,
        'high',
        `${issue.category} issues are never repaired unattended`,
      );
    }
    const file = issue.filePath;
    if (file) {
      if (!isSafeRelativePath(file))
        return block('unsafe_path', file, 'high', 'the path leaves the repository');
      const glob = this.protectedBy(file);
      if (glob) return block('protected_path', glob, 'high', `${file} matches protected path ${glob}`);
      const roots = sourceRoots(scan);
      if (
        roots.length &&
        !file
          .split('/')
          .slice(0, -1)
          .some((d) => roots.includes(d))
      ) {
        return block('outside_source_roots', file, 'high', `${file} is outside ${roots.join(', ')}`);
      }
    }
    if (issue.category === 'unknown') {
      return block('category', 'unknown', 'unknown', 'the issue could not be classified');
    }
    const entry = file ? scan.files.find((f) => f.path === file) : undefined;
    if (!file || issue.line === undefined || !entry) {
      const why = !file ? 'it names no file' : !entry ? `${file} is not in the scan` : 'it names no line';
      return block('INSUFFICIENT_CONTEXT', why, 'unknown', why);
    }

    let rank = 1;
    const add = (name: string, value: Factor['value'], effect: 'raises' | 'lowers') => {
      factors.push({ name, value, effect });
      rank += effect === 'raises' ? 1 : -1;
    };
    if (issue.category === 'bug') add('category', 'bug', 'raises');
    const lines = lineCount(scan.rootPath, file, entry.sizeBytes);
    if (lines > LARGE_FILE_LINES) add('file_lines', lines, 'raises');
    const tests = Boolean(this.policy.testCommand ?? scan.detectedCommands.test);
    add('tests_detected', tests, tests ? 'lowers' : 'raises');
    if (issue.rule && this.allow.has(issue.rule)) add('allow_listed_rule', issue.rule, 'lowers');
    if (effectiveSeverity(issue) === 'BLOCKER') {
      add('severity', 'BLOCKER', 'raises');
      rank = 2;
    }
    const level = LEVELS[Math.min(2, Math.max(0, rank))] as RiskLevel;
    const list = factors.map((f) => `${f.name}=${String(f.value)} ${f.effect}`).join(', ');
    return done(level, `Risk ${level}: ${list}.`);
  }
}

/** Known source directories that really occur in the scan. Empty (flat repository) disables the check. */
export function sourceRoots(scan: ScanResult): string[] {
  const dirs = new Set(scan.files.flatMap((f) => f.path.split('/').slice(0, -1)));
  return SOURCE_ROOT_NAMES.filter((n) => dirs.has(n));
}

function lineCount(root: string, file: string, sizeBytes: number): number {
  if (sizeBytes <= LARGE_FILE_LINES) return 0; // more than 1,500 lines needs more than 1,500 bytes
  try {
    return readFileSync(resolve(root, file), 'utf8').split('\n').length;
  } catch {
    return LARGE_FILE_LINES + 1; // unreadable: treat as large, the cautious answer
  }
}
