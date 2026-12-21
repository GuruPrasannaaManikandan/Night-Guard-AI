import type { ISODateTime, TaskId } from './common.js';
import type { TaskKind } from './tasks.js';
export type IssueCategory = 'bug' | 'vulnerability' | 'code_smell' | 'security_hotspot' | 'unknown';
export interface MaintenanceIssue {
  issueId: string; source: 'sonarqube' | 'github_checks' | 'test_runs' | 'npm';
  category: IssueCategory; sourceType?: string; sourceSeverity?: string; classificationNote?: string;
  filePath?: string; line?: number; rule?: string; message: string;
  raw: Record<string, unknown>;
}
export type RiskLevel = 'low' | 'medium' | 'high' | 'unknown';
export interface RiskAssessment {
  issueId: string; level: RiskLevel; repairable: boolean;
  factors: { name: string; value: string | number | boolean; effect: 'raises' | 'lowers' | 'blocks' }[];
  explanation: string; assessedAt: ISODateTime;
}
export interface VerificationRequirements {
  build: 'required' | 'optional' | 'skip';
  unitTests: 'required' | 'optional' | 'skip';
  regression: 'required' | 'optional' | 'skip';
  staticAnalysis: 'required'; qualityGate: 'required'; issueResolved: 'required';
}
export interface RepairPlan {
  planId: string; taskId: TaskId; issueId: string; kind: TaskKind; objective: string;
  files: string[];
  contextSnippets: { path: string; startLine: number; endLine: number; text: string }[];
  ruleDescription?: string; constraints: string[]; expectedOutcome: string;
  risk: RiskAssessment; verification: VerificationRequirements; createdAt: ISODateTime;
}
