/** Public interfaces of the issue pipeline (doc 02 §5). */
import type { Result } from '../contracts/common.js';
import type {
  MaintenanceIssue,
  PlanInput,
  PrioritisedIssue,
  RepairPlan,
  RetrievalMeta,
  RiskAssessment,
} from '../contracts/maintenance.js';
import type { ScanResult } from '../contracts/repository.js';
import type { Task } from '../contracts/tasks.js';

export interface IssueService {
  discover(opts: { branch?: string }): Promise<Result<{ issues: MaintenanceIssue[]; meta: RetrievalMeta }>>;
}
export interface RiskAssessor {
  assess(issue: MaintenanceIssue, scan: ScanResult): RiskAssessment;
}
export interface Prioritiser {
  prioritise(items: { issue: MaintenanceIssue; risk: RiskAssessment }[]): PrioritisedIssue[];
}
export interface RepairPlanner {
  plan(input: PlanInput): Result<{ plan: RepairPlan; task: Task }>;
}
