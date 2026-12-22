/**
 * Agent tool wrappers over other owners' services (ports). Each tool:
 *   - reads its inputs from the current ExecutionScope (host data, not model arguments),
 *   - calls the real service,
 *   - records the service's output in the scope (stage results are taken from these records),
 *   - returns a compact JSON summary to the model.
 * Planner guard (doc 01 §3.2): risk levels and repairability come from RiskAssessor only.
 */
import type { RunId } from '../contracts/common.js';
import type {
  MaintenanceIssue,
  PrioritisedIssue,
  RepairPlan,
  RetrievalMeta,
  RiskAssessment,
} from '../contracts/maintenance.js';
import type { RepairExecution } from '../contracts/repair.js';
import type { BranchInfo, RepositoryContext, ScanResult } from '../contracts/repository.js';
import type { Task } from '../contracts/tasks.js';
import type { StateStore } from '../contracts/persistence.js';
import type { VerificationResult } from '../contracts/verification.js';
import type { Workspace } from '../contracts/workspace.js';
import type { DiscoveryTaskId } from '../contracts/common.js';
import { NightGuardFailure, makeError } from '../core/errors.js';
import type {
  BranchDetector,
  IssueService,
  Prioritiser,
  RepairPlanner,
  ReportBuilder,
  ReportRenderer,
  RepositoryAdapter,
  RepositoryScanner,
  RiskAssessor,
  VerificationPipeline,
} from '../orchestration/ports.js';
import type { AgentTool, AgentToolset } from '../runtime/omega.js';
import { currentScope, lastOutput, record, trackTool } from './scope.js';

export interface ToolServices {
  repository: RepositoryAdapter;
  scanner: RepositoryScanner;
  branches: BranchDetector;
  issues: IssueService;
  risk: RiskAssessor;
  prioritiser: Prioritiser;
  planner: RepairPlanner;
  verification: VerificationPipeline;
  reportBuilder: ReportBuilder;
  reportRenderer: ReportRenderer;
  store: Pick<StateStore, 'load'>;
}

/** Scope inputs each stage provides. */
export interface DiscoverInputs {
  repositoryPath: string;
  exclude: string[];
  maxFiles?: number;
  branch?: string;
  repositoryId: string;
  baseSha: string;
  discoveryTaskId: DiscoveryTaskId;
  maxAttempts: number;
}
export interface VerifyInputs {
  execution: RepairExecution;
  plan: RepairPlan;
  workspace: Workspace;
}

export interface ScoutOutput {
  context: RepositoryContext;
  branches: BranchInfo;
  scan: ScanResult;
}
export interface PlannerOutput {
  plans: { plan: RepairPlan; task: Task }[];
  reviewOnly: PrioritisedIssue[];
  meta: RetrievalMeta;
  issues: MaintenanceIssue[];
  rejectedPlans: { issueId: string; code: string; message: string }[];
}

const EMPTY = { type: 'object', properties: {}, additionalProperties: true } as const;

function guard(name: string, fn: () => Promise<unknown>): AgentTool['execute'] {
  return async () => {
    try {
      return await trackTool(fn());
    } catch (err) {
      const msg =
        err instanceof NightGuardFailure ? err.message : err instanceof Error ? err.message : String(err);
      record(name, false, { error: msg });
      return { ok: false, error: msg };
    }
  };
}

const failure = (code: Parameters<typeof makeError>[0], msg: string, op: string) =>
  new NightGuardFailure(makeError(code, msg, 'agents/tools', op));

/** A model may call the tool twice, also in one turn: the pipeline runs once per execution. */
const verifications = new WeakMap<object, Promise<VerificationResult>>();

export function buildToolset(s: ToolServices): AgentToolset {
  const scan_repository: AgentTool = {
    name: 'scan_repository',
    description: 'Connect to the configured repository and scan its files (read-only).',
    inputSchema: EMPTY,
    execute: guard('scan_repository', async () => {
      const inp = currentScope().inputs as unknown as DiscoverInputs;
      const ctx = await s.repository.connect(inp.repositoryPath);
      if (!ctx.ok) throw new NightGuardFailure(ctx.error);
      const scan = await s.scanner.scan(ctx.value, {
        exclude: inp.exclude,
        ...(inp.maxFiles ? { maxFiles: inp.maxFiles } : {}),
      });
      record('scan_repository', true, { context: ctx.value, scan });
      return {
        ok: true,
        files: scan.files.length,
        projectTypes: scan.projectTypes,
        truncated: scan.truncated,
      };
    }),
  };
  const detect_branches: AgentTool = {
    name: 'detect_branches',
    description: 'Detect the current, default and protected branches (read-only).',
    inputSchema: EMPTY,
    execute: guard('detect_branches', async () => {
      const scanned = lastOutput<{ context: RepositoryContext }>(currentScope().records, 'scan_repository');
      const ctx = scanned?.context ?? s.repository.getContext();
      const b = await s.branches.detect(ctx);
      if (!b.ok) throw new NightGuardFailure(b.error);
      record('detect_branches', true, b.value);
      return {
        ok: true,
        defaultBranch: b.value.defaultBranch,
        protected: b.value.protectedBranches.includes(b.value.defaultBranch),
      };
    }),
  };

  const fetch_sonar_issues: AgentTool = {
    name: 'fetch_sonar_issues',
    description: 'Retrieve open SonarQube Cloud issues for the repository.',
    inputSchema: EMPTY,
    execute: guard('fetch_sonar_issues', async () => {
      const inp = currentScope().inputs as unknown as DiscoverInputs;
      const r = await s.issues.discover(inp.branch ? { branch: inp.branch } : {});
      if (!r.ok) throw new NightGuardFailure(r.error);
      record('fetch_sonar_issues', true, r.value);
      return {
        ok: true,
        fetched: r.value.meta.fetched,
        total: r.value.meta.total,
        complete: r.value.meta.complete,
      };
    }),
  };
  const assess_and_prioritise: AgentTool = {
    name: 'assess_and_prioritise',
    description: 'Assess risk for each retrieved issue (rule based) and rank them.',
    inputSchema: EMPTY,
    execute: guard('assess_and_prioritise', async () => {
      const recs = currentScope().records;
      const fetched = lastOutput<{ issues: MaintenanceIssue[] }>(recs, 'fetch_sonar_issues');
      const scan = lastOutput<{ scan: ScanResult }>(recs, 'scan_repository')?.scan;
      if (!fetched)
        throw failure('AGENT_RUN_FAILED', 'fetch_sonar_issues has not succeeded', 'assess_and_prioritise');
      if (!scan) throw failure('AGENT_RUN_FAILED', 'no repository scan available', 'assess_and_prioritise');
      const items = fetched.issues.map((issue) => ({ issue, risk: s.risk.assess(issue, scan) }));
      const ranked = s.prioritiser.prioritise(items);
      record('assess_and_prioritise', true, { items, ranked });
      return {
        ok: true,
        executable: ranked.filter((p) => p.queue === 'executable').length,
        reviewOnly: ranked.filter((p) => p.queue === 'review_only').length,
      };
    }),
  };
  const build_repair_plans: AgentTool = {
    name: 'build_repair_plans',
    description: 'Build a RepairPlan and Task for every executable issue.',
    inputSchema: EMPTY,
    execute: guard('build_repair_plans', async () => {
      const sc = currentScope();
      const inp = sc.inputs as unknown as DiscoverInputs;
      const fetched = lastOutput<{ issues: MaintenanceIssue[]; meta: RetrievalMeta }>(
        sc.records,
        'fetch_sonar_issues',
      );
      const assessed = lastOutput<{
        items: { issue: MaintenanceIssue; risk: RiskAssessment }[];
        ranked: PrioritisedIssue[];
      }>(sc.records, 'assess_and_prioritise');
      const scan = lastOutput<{ scan: ScanResult }>(sc.records, 'scan_repository')?.scan;
      if (!fetched || !assessed || !scan)
        throw failure('AGENT_RUN_FAILED', 'issues must be fetched and assessed first', 'build_repair_plans');
      const out: PlannerOutput = {
        plans: [],
        reviewOnly: [],
        meta: fetched.meta,
        issues: fetched.issues,
        rejectedPlans: [],
      };
      for (const p of assessed.ranked) {
        if (p.queue !== 'executable') {
          out.reviewOnly.push(p);
          continue;
        }
        const item = assessed.items.find((i) => i.issue.issueId === p.issueId);
        if (!item) continue;
        const r = s.planner.plan({
          runId: sc.runId,
          repositoryId: inp.repositoryId,
          baseSha: inp.baseSha,
          discoveryTaskId: inp.discoveryTaskId,
          issue: item.issue,
          risk: item.risk, // rule-based risk, never model-modified
          prioritised: p,
          scan,
          maxAttempts: inp.maxAttempts,
        });
        if (r.ok) out.plans.push(r.value);
        else out.rejectedPlans.push({ issueId: p.issueId, code: r.error.code, message: r.error.message });
      }
      record('build_repair_plans', true, out);
      return {
        ok: true,
        plans: out.plans.length,
        reviewOnly: out.reviewOnly.length,
        rejected: out.rejectedPlans.length,
      };
    }),
  };

  const run_verification: AgentTool = {
    name: 'run_verification',
    description:
      'Run the fixed verification pipeline (build, tests, regression, analysis, quality gate, issue check).',
    inputSchema: EMPTY,
    execute: guard('run_verification', async () => {
      const scope = currentScope();
      const inp = scope.inputs as unknown as VerifyInputs;
      // The verification has its own execution id (matrix §6.1, `x-<taskId>-<attempt>-verify`). The pipeline
      // stores its result under the id it is given, and PrService and recovery read it by the id the engine
      // records on the task (`lastExecutionId`), so it must not get the repair's id (proposal C21).
      const execution: RepairExecution = { ...inp.execution, executionId: scope.executionId };
      let running = verifications.get(scope);
      if (!running) {
        running = s.verification.verify(execution, inp.plan, inp.workspace, scope.signal);
        verifications.set(scope, running);
        running.catch(() => verifications.delete(scope)); // a failed one may be tried again
      }
      const result = await running;
      record('run_verification', true, result);
      return { ok: true, decision: result.decision, reasons: result.reasons };
    }),
  };

  const get_run_summary: AgentTool = {
    name: 'get_run_summary',
    description: 'Build the morning report data for this run from persisted state.',
    inputSchema: EMPTY,
    execute: guard('get_run_summary', async () => {
      const runId: RunId = currentScope().runId;
      const r = await s.reportBuilder.build(runId);
      if (!r.ok) throw new NightGuardFailure(r.error);
      record('get_run_summary', true, r.value);
      return { ok: true, report: r.value };
    }),
  };
  const render_report: AgentTool = {
    name: 'render_report',
    description: 'Render report.md, report.json and report.html, with your narrative paragraph.',
    inputSchema: {
      type: 'object',
      properties: { narrative: { type: 'string', maxLength: 2000 } },
      additionalProperties: false,
    },
    execute: async (args) => {
      try {
        const report = lastOutput<Parameters<ReportRenderer['renderAll']>[0]>(
          currentScope().records,
          'get_run_summary',
        );
        if (!report) throw failure('AGENT_RUN_FAILED', 'get_run_summary has not succeeded', 'render_report');
        const narrative = typeof args.narrative === 'string' ? args.narrative.slice(0, 2000) : undefined;
        const r = await s.reportRenderer.renderAll(report, narrative);
        if (!r.ok) throw new NightGuardFailure(r.error);
        record('render_report', true, { paths: r.value, narrative });
        return { ok: true, paths: r.value };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        record('render_report', false, { error: msg });
        return { ok: false, error: msg };
      }
    },
  };

  return {
    scout: [scan_repository, detect_branches],
    planner: [fetch_sonar_issues, assess_and_prioritise, build_repair_plans],
    verifier: [run_verification],
    reporter: [get_run_summary, render_report],
  };
}
