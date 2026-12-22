/**
 * Maintenance issues and plans — INTEGRATION_MATRIX §7.5. Producer: Chetan (transcribed, not implemented here).
 * D13: PlanInput defined here (recommended, pending Chetan's confirmation).
 */
import type { DiscoveryTaskId, ISODateTime, RunId, TaskId, TaskKind } from './common.js';
import type { ScanResult } from './repository.js';

export interface SonarIssue {
  key: string;
  rule: string;
  type?: 'BUG' | 'VULNERABILITY' | 'CODE_SMELL' | 'SECURITY_HOTSPOT';
  severity?: 'BLOCKER' | 'CRITICAL' | 'MAJOR' | 'MINOR' | 'INFO';
  impacts?: { softwareQuality: string; severity: string }[];
  component: string;
  filePath?: string;
  line?: number;
  textRange?: { startLine: number; endLine: number; startOffset: number; endOffset: number };
  message: string;
  status: string;
  effort?: string;
  tags: string[];
  creationDate?: ISODateTime;
  updateDate?: ISODateTime;
}
export interface RetrievalMeta {
  total: number;
  fetched: number;
  complete: boolean;
  pages: number;
  retrievedAt: ISODateTime;
}

export type IssueCategory = 'bug' | 'vulnerability' | 'code_smell' | 'security_hotspot' | 'unknown';
export interface MaintenanceIssue {
  issueId: string;
  source: 'sonarqube' | 'github_checks' | 'test_runs' | 'npm';
  category: IssueCategory;
  sourceType?: string;
  sourceSeverity?: string;
  classificationNote?: string;
  filePath?: string;
  line?: number;
  rule?: string;
  message: string;
  raw: SonarIssue | Record<string, unknown>;
}
export type RiskLevel = 'low' | 'medium' | 'high' | 'unknown';
export interface RiskAssessment {
  issueId: string;
  level: RiskLevel;
  repairable: boolean;
  factors: { name: string; value: string | number | boolean; effect: 'raises' | 'lowers' | 'blocks' }[];
  explanation: string;
  assessedAt: ISODateTime;
}
export interface PrioritisedIssue {
  issueId: string;
  score: number;
  rank: number;
  rationale: string;
  queue: 'executable' | 'review_only';
}

export type Requirement = 'required' | 'optional' | 'skip';
export interface VerificationRequirements {
  build: Requirement;
  unitTests: Requirement;
  regression: Requirement;
  staticAnalysis: 'required';
  qualityGate: 'required';
  issueResolved: 'required';
}
export interface RepairPlan {
  planId: string; // `p-${taskId}`
  taskId: TaskId;
  issueId: string;
  kind: TaskKind;
  objective: string;
  files: string[];
  contextSnippets: { path: string; startLine: number; endLine: number; text: string }[];
  ruleDescription?: string;
  constraints: string[];
  expectedOutcome: string;
  risk: RiskAssessment;
  verification: VerificationRequirements;
  createdAt: ISODateTime;
}

/** D13: input to Chetan's RepairPlanner.plan (doc 02 §5). */
export interface PlanInput {
  runId: RunId;
  repositoryId: string;
  baseSha: string;
  discoveryTaskId: DiscoveryTaskId;
  issue: MaintenanceIssue;
  risk: RiskAssessment;
  prioritised: PrioritisedIssue;
  scan: ScanResult;
  maxAttempts: number;
}
