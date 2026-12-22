/**
 * Shared primitives and the error model — INTEGRATION_MATRIX §7.1.
 * Rule: src/contracts imports nothing from NightGuard outside src/contracts (§3.4 rule 1).
 *
 * Review-package decisions applied here (recommended option, pending four-way confirmation):
 *   D1 — DiscoveryTaskId / WorkItemId for scout and planner messages.
 */
import type { ErrorCategory, ErrorCode } from './errors.js';
export type { ErrorCategory } from './errors.js';

export type ISODateTime = string; // ISO-8601 UTC with milliseconds and 'Z'
export type RunId = string; // ng-YYYYMMDD-HHMMSS-xxxxxx
export type TaskId = string; // t-<16 hex>
/** D1: run-scoped id of one discovery cycle (scout + planner). `dt-<runId>-<cycle, 3 digits>`. Never a Task. */
export type DiscoveryTaskId = string;
/** D1: what an AgentMessage / ExecutionEvent may be about: a real task or a discovery cycle. */
export type WorkItemId = TaskId | DiscoveryTaskId;
export type TaskKind = 'sonar_issue' | 'pr_failure' | 'flaky_test' | 'dependency_update';
export type AgentId = 'scout' | 'planner' | 'repair' | 'verifier' | 'reporter';
export const AGENT_IDS: readonly AgentId[] = ['scout', 'planner', 'repair', 'verifier', 'reporter'];

export type DataStatus = 'available' | 'unavailable' | 'not_configured' | 'not_attempted';

export interface NightGuardError {
  code: ErrorCode;
  category: ErrorCategory;
  message: string; // human readable, already redacted
  component: string; // e.g. 'integrations/sonarqube'
  operation: string; // e.g. 'issues.search'
  retryable: boolean;
  runId?: RunId;
  taskId?: TaskId;
  details?: Record<string, unknown>;
  cause?: { name: string; message: string };
  occurredAt: ISODateTime;
}

/** Result type used by every public module method that can fail expectedly. */
export type Result<T> = { ok: true; value: T } | { ok: false; error: NightGuardError };
