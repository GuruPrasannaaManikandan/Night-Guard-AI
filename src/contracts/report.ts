/**
 * Morning report — INTEGRATION_MATRIX §7.10. Producer: Agneay (transcribed, not implemented here).
 */
import type { AgentId, DataStatus, ISODateTime, RunId, TaskId } from './common.js';
import type { AgentState, SessionState } from './orchestration.js';
import type { RecoveryRecord } from './persistence.js';
import type { TaskState } from './tasks.js';
import type {
  AnalysisResult,
  CheckStatus,
  IssueResolutionCheck,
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
  taskSummary: { total: number; byState: Record<TaskState, number> };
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
  prSummaries?: unknown[]; // P1, PrSummary[] (D12: stays unknown until P1)
  dependencies?: unknown; // P1, DependencyReportSection
  sections: Record<string, DataStatus>;
  narrative?: { text: string; generatedBy: 'reporter-agent'; model: string };
}
