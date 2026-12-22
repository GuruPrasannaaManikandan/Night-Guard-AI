/** Public interface of the issue pipeline (doc 02 §5). */
export { SonarIssueService } from './IssueService.js';
export type { IssueFilter } from './IssueService.js';
export { classify, effectiveSeverity } from './classify/Classifier.js';
export { RuleRiskAssessor } from './risk/RiskAssessor.js';
export type { RiskPolicy } from './risk/RiskAssessor.js';
export { DEFAULT_ALLOW_RULES } from './risk/rules.js';
export { ScorePrioritiser, effortMinutes } from './Prioritiser.js';
export { SonarRepairPlanner } from './RepairPlanner.js';
export type { PlannerOptions } from './RepairPlanner.js';
export { RepairPlanSchema } from './schemas.js';
export type { IssueService, Prioritiser, RepairPlanner, RiskAssessor } from './types.js';
