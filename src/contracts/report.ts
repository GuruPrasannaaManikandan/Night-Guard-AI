/**
 * Morning report — INTEGRATION_MATRIX §7.10. Producer: Agneay (transcribed, not implemented here).
 */
import type { AgentId, DataStatus, ISODateTime, RunId, TaskId } from './common.js';
import type { AgentState, SessionState } from './orchestration.js';
import type { RecoveryRecord } from './persistence.js';
import type { TaskState } from './tasks.js';
import type {
  AnalysisResult,
  CheckResult,
  CheckStatus,
  IssueResolutionCheck,
  PullRequestRecord,
  PullRequestRef,
  QualityGateResult,
} from './verification.js';

export type Outcome =
  | 'succeeded'
  | 'failed'
  | 'rejected'
  | 'skipped'
  | 'interrupted'
  | 'inconclusive'
  | 'not_attempted'
  | 'unavailable'
  | 'pending';

/** F83. The categories are the task states, so they never overlap. */
export interface TaskSummary {
  total: number;
  byState: Record<TaskState, number>;
}

/** F26. `flaky` needs both passes and failures in at least `flaky.minRuns` runs. */
export interface FlakyTestVerdict {
  testId: string;
  passes: number;
  failures: number;
  total: number;
  verdict: 'stable_pass' | 'stable_fail' | 'flaky' | 'insufficient_evidence';
}

// ---- F16–F19, F23 (P1, C26)
export interface PrChangeEvent {
  type: 'opened' | 'updated' | 'closed';
  prNumber: number;
  pr: PullRequestRecord;
  previous?: PullRequestRecord;
  detectedAt: ISODateTime;
}
export interface PrSnapshot {
  capturedAt: ISODateTime;
  repository: string;
  pullRequests: Record<number, PullRequestRecord>;
}
export interface FailureAnalysis {
  prNumber?: number;
  sha: string;
  check: CheckResult;
  failingStep?: string;
  logExcerpt: string;
  retrieval: 'complete' | 'unavailable';
  reason?: string;
}
export interface Diagnosis {
  observedError: string;
  evidenceRefs: string[];
  hypotheses: { text: string; confidence: number; evidenceRefs: string[] }[];
  confirmedCause: string | null;
}
export interface PrSummary {
  pr: PullRequestRecord;
  failures: FailureAnalysis[];
  diagnosis?: Diagnosis;
  repairs: { status: 'not_attempted' | 'succeeded' | 'failed'; reason?: string }[];
  changedFiles: string[];
  verification: { name: string; status: CheckResult['status'] }[];
  unresolved: string[];
  outcome: Outcome;
}

export interface MorningReport {
  reportVersion: 1;
  generatedAt: ISODateTime;
  runId: RunId;
  product: { name: 'NightGuard AI'; version: string };
  session: {
    state: SessionState;
    startedAt: ISODateTime;
    endedAt?: ISODateTime;
    durationMs?: number;
    recoveries: number;
  };
  repository: { fullName?: string; rootPath: string; defaultBranch: string; baseSha: string };
  summary: {
    issuesDiscovered: number;
    issuesPrioritised: number;
    repairAttempts: number;
    accepted: number;
    rejected: number;
    failed: number;
    pending: number;
    interrupted: number;
    awaitingHuman: number;
    pullRequests: number;
  };
  taskSummary: TaskSummary;
  tasks: {
    taskId: TaskId;
    issueId: string;
    title: string;
    state: TaskState;
    attempts: number;
    outcome: Outcome;
    reason?: string;
    changedFiles: string[];
    verification?: {
      build: CheckStatus;
      tests: CheckStatus;
      regression: CheckStatus;
      analysis: AnalysisResult['status'];
      qualityGate: QualityGateResult['status'];
      issueResolved: IssueResolutionCheck['resolved'];
    };
    pullRequest?: PullRequestRef;
  }[];
  qualityGate: { mainBranch: QualityGateResult | { status: 'unavailable' } };
  agents: { agentId: AgentId; tasksHandled: number; failures: number; lastStatus: AgentState }[];
  recoveries: RecoveryRecord[];
  outcomes: { ref: string; kind: 'task' | 'operation'; outcome: Outcome; reason: string }[];
  humanActions: { taskId?: TaskId; action: string; reason: string }[];
  prSummaries?: PrSummary[]; // P1
  dependencies?: unknown; // P1, DependencyReportSection
  flakyTests?: FlakyTestVerdict[]; // P1, F26
  sections: Record<string, DataStatus>;
  narrative?: { text: string; generatedBy: 'reporter-agent'; model: string };
}
