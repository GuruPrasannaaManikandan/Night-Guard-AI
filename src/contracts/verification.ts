/**
 * Verification — INTEGRATION_MATRIX §7.7. Producer: Deeraj (transcribed, not implemented here).
 */
import type { ISODateTime, NightGuardError, TaskId } from './common.js';
import type { VerificationRequirements } from './maintenance.js';

export type CheckStatus = 'passed' | 'failed' | 'skipped' | 'unavailable' | 'timed_out' | 'pending';
export interface CommandResult {
  command: string;
  cwd: string;
  exitCode: number | null;
  signal?: string;
  durationMs: number;
  stdoutPath: string;
  stderrPath: string;
  timedOut: boolean;
}
export interface BuildResult {
  status: CheckStatus;
  reason?: string;
  command?: CommandResult;
  revision: string;
}
export interface TestResult {
  status: CheckStatus;
  reason?: string;
  command?: CommandResult;
  summary?: { passed: number; failed: number; skipped: number };
  failingTests?: string[];
  revision: string;
}
export interface RegressionResult {
  status: CheckStatus;
  baselineAvailable: boolean;
  baselineRevision?: string;
  newFailures: string[];
  fixed: string[];
  revision: string;
}
export interface AnalysisResult {
  status: 'success' | 'failed' | 'pending' | 'unavailable';
  ceTaskId?: string;
  analysisId?: string;
  projectKey: string;
  branch?: string;
  pullRequest?: string;
  revision: string;
  dashboardUrl?: string;
  error?: NightGuardError;
}
export interface QualityGateResult {
  status: 'passed' | 'failed' | 'pending' | 'unavailable';
  sonarStatus?: 'OK' | 'ERROR' | 'NONE' | 'WARN';
  conditions: { metric: string; status: string; actual?: string; threshold?: string }[];
  analysisId?: string;
  retrievedAt: ISODateTime;
}
export interface IssueResolutionCheck {
  issueId: string;
  taskId: TaskId;
  revision: string;
  resolved: 'yes' | 'no' | 'inconclusive';
  evidence: string;
}
export interface VerificationEvidence {
  taskId: TaskId;
  revision: string;
  requirements: VerificationRequirements;
  isolation: {
    verified: boolean;
    defaultBranchShaBefore: string;
    defaultBranchShaAfter: string;
    outOfScopeFiles: string[];
  };
  build: BuildResult;
  tests: TestResult;
  regression: RegressionResult;
  analysis: AnalysisResult;
  qualityGate: QualityGateResult;
  issueResolution: IssueResolutionCheck;
}
export interface VerificationResult {
  taskId: TaskId;
  executionId: string;
  revision: string;
  decision: 'accepted' | 'rejected';
  reasons: string[];
  evidence: VerificationEvidence;
  decidedAt: ISODateTime;
}
export interface PullRequestRef {
  number: number;
  url: string;
  head: string;
  base: string;
  draft: boolean;
  createdAt: ISODateTime;
  reused: boolean;
}
export interface PullRequestRecord {
  number: number;
  title: string;
  head: string;
  base: string;
  author: string;
  state: 'open' | 'closed' | 'merged';
  draft: boolean;
  headSha: string;
  updatedAt: ISODateTime;
  /** The description, when the adapter read it: it carries NightGuard's marker (doc 03 §2.5). */
  body?: string;
  checks?: CheckResult[];
}
export interface CheckResult {
  name: string;
  checkRunId: number;
  status: 'success' | 'failure' | 'cancelled' | 'pending' | 'skipped' | 'unknown';
  detailsUrl?: string;
}
