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
import type { Result, RunId } from '../contracts/common.js';
import type { RepairPlan } from '../contracts/maintenance.js';
import type { RepairExecution } from '../contracts/repair.js';
import type { BranchInfo, RepositoryContext, ScanResult } from '../contracts/repository.js';
import type { Task } from '../contracts/tasks.js';
import type { PullRequestRef, VerificationEvidence, VerificationResult } from '../contracts/verification.js';
import type { Workspace } from '../contracts/workspace.js';
import type { MorningReport } from '../contracts/report.js';

// ---- Deeraj (doc 03) ---- implemented: re-exported from the owner's modules.
export type { RetryDecision, RetryPolicy } from '../recovery/RetryPolicy.js';
export type { DedupDecision, TaskRegistry } from '../persistence/TaskRegistry.js';
export type { RecoveryService } from '../recovery/RecoveryService.js';
export interface WorkspaceManager {
  create(task: Task, baseSha: string): Promise<Result<Workspace>>;
  reset(ws: Workspace): Promise<void>;
  verifyIsolation(ws: Workspace, before: BranchInfo): Promise<VerificationEvidence['isolation']>;
  /** Refuses (ISOLATION_FAILED) when the worktree is no longer at `acceptedRevision`. */
  commit(ws: Workspace, task: Task, msg: string, acceptedRevision?: string): Promise<string>;
  push(ws: Workspace): Promise<Result<void>>;
  remove(ws: Workspace): Promise<void>;
}
export interface VerificationPipeline {
  /** Rejects when `signal` aborts, after ending the command that was running. */
  verify(
    execution: RepairExecution,
    plan: RepairPlan,
    ws: Workspace,
    signal?: AbortSignal,
  ): Promise<VerificationResult>;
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
