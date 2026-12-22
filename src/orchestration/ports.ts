/**
 * Integration boundary: the interfaces of OTHER developers' services that orchestration consumes,
 * transcribed from their documents. They are implemented by their owners, never here.
 * When an owner's module lands, replace the transcription with `export type { … } from '<their module>'`.
 *
 *   Deeraj  — doc 03 §2.4, §2.5, §4, §5  (RetryPolicy, TaskRegistry, RecoveryService, WorkspaceManager,
 *                                          VerificationPipeline, PrService)
 *   Chetan  — doc 02 §3.2, §5            (RepairService, TirionAdapter, IssueService, RiskAssessor,
 *                                          Prioritiser, RepairPlanner)
 *   Agneay  — doc 04 §2, §5              (RepositoryAdapter, RepositoryScanner, BranchDetector, Redactor)
 */
import type { NightGuardError, Result, RunId, TaskId } from '../contracts/common.js';
import type { RepairPlan } from '../contracts/maintenance.js';
import type { RecoveryRecord } from '../contracts/persistence.js';
import type { RepairExecution } from '../contracts/repair.js';
import type { BranchInfo, RepositoryContext, ScanResult } from '../contracts/repository.js';
import type { Task, TaskState } from '../contracts/tasks.js';
import type { PullRequestRef, VerificationEvidence, VerificationResult } from '../contracts/verification.js';
import type { Workspace } from '../contracts/workspace.js';
import type { MorningReport } from '../contracts/report.js';

// ---- Deeraj (doc 03) ----
export interface RetryDecision {
  retry: boolean;
  delayMs: number;
  reason: string;
  nextState: 'retry_pending' | 'failed' | 'awaiting_human_review';
}
export interface RetryPolicy {
  decide(error: NightGuardError, attempt: number, maxAttempts: number): RetryDecision;
}
export interface DedupDecision {
  taskId: TaskId;
  action: 'created' | 'linked_existing' | 'skipped_completed';
  existingState?: TaskState;
}
export interface TaskRegistry {
  upsert(runId: RunId, candidate: Task): Promise<DedupDecision>;
}
export interface RecoveryService {
  plan(runId: RunId): Promise<Result<RecoveryRecord>>;
  apply(record: RecoveryRecord): Promise<void>;
}
export interface WorkspaceManager {
  create(task: Task, baseSha: string): Promise<Result<Workspace>>;
  reset(ws: Workspace): Promise<void>;
  verifyIsolation(ws: Workspace, before: BranchInfo): Promise<VerificationEvidence['isolation']>;
  commit(ws: Workspace, task: Task, msg: string): Promise<string>;
  push(ws: Workspace): Promise<Result<void>>;
  remove(ws: Workspace): Promise<void>;
}
export interface VerificationPipeline {
  verify(execution: RepairExecution, plan: RepairPlan, ws: Workspace): Promise<VerificationResult>;
}
export interface PrService {
  createForAcceptedTask(task: Task, result: VerificationResult): Promise<Result<PullRequestRef>>;
}

// ---- Chetan (doc 02): declared by the owning modules ----
export type { RepairPrompt, TirionAdapter, TirionInvocation } from '../integrations/tirion/types.js';
export type { RepairService } from '../repair/types.js';
export type { IssueService, Prioritiser, RepairPlanner, RiskAssessor } from '../maintenance/types.js';

// ---- Agneay (doc 04) ----
export interface RepositoryAdapter {
  connect(path: string): Promise<Result<RepositoryContext>>;
  getContext(): RepositoryContext;
}
export interface RepositoryScanner {
  scan(ctx: RepositoryContext, opts: { exclude: string[]; maxFiles?: number }): Promise<ScanResult>;
}
export interface BranchDetector {
  detect(ctx: RepositoryContext): Promise<Result<BranchInfo>>;
}
export interface Redactor {
  redact(text: string): string;
}

/**
 * ASSUMPTION (flagged for Agneay): doc 04 §6 names `ReportBuilder.build(runId)` → MorningReport and three
 * renderers but gives no signature. Orchestration needs only these two calls; Agneay's module should
 * satisfy (or replace) this transcription.
 */
export interface ReportBuilder {
  build(runId: RunId): Promise<Result<MorningReport>>;
}
export interface ReportRenderer {
  /** Writes report.md / report.json / report.html; `narrative` is the reporter agent's paragraph. */
  renderAll(report: MorningReport, narrative?: string): Promise<Result<string[]>>;
}

// ---- Orchestration's own port, wired by the composition root ----
/**
 * Reads back the VerificationResult persisted for a verify execution (proposal C21, needs Deeraj's
 * confirmation). undefined ⇒ nothing usable is stored.
 */
export interface VerificationResultReader {
  read(runId: RunId, executionId: string): Promise<VerificationResult | undefined>;
}
