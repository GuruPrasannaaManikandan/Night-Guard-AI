/**
 * F13–F15, F49, F51, F52: turns a RepairPlan and a Workspace into a Tirion invocation, and the finished
 * process into a RepairExecution. It never starts Tirion itself: Prasannaa's RepairStage does, through
 * Omega's SubagentSupervisor.
 *
 * F15: the engine appends the AttemptRecord for each repair, so this service does not append another one.
 */
import { mkdir, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { NightGuardError, Result, RunId, TaskId } from '../contracts/common.js';
import type { EventBus } from '../contracts/events.js';
import { executionIdOf } from '../contracts/ids.js';
import type { MaintenanceIssue, RepairPlan, SonarIssue } from '../contracts/maintenance.js';
import type { AttemptRecord, StateStore } from '../contracts/persistence.js';
import type { RepairExecution, RepairExecutionStatus, Workspace } from '../contracts/repair.js';
import type { AnalysisResult, IssueResolutionCheck } from '../contracts/verification.js';
import { fail, makeError, ok } from '../core/errors.js';
import type { SonarClient } from '../integrations/sonarqube/index.js';
import type {
  CliTirionAdapter,
  ContextProvider,
  PromptBuilder,
  RepairPrompt,
  TirionInvocation,
} from '../integrations/tirion/index.js';
import type { ChangeDetector, Detection } from './ChangeDetector.js';
import { FULL_PATTERN, fullScanBranch } from './fullScan.js';
import type { FullScan } from './fullScan.js';
import { stillOpen } from './issueResolution.js';
import type { RepairService, TirionExecutionRecord } from './types.js';

const C = 'repair/RepairService';

export interface RepairServiceDeps {
  runId: RunId;
  store: Pick<StateStore, 'load' | 'listHistory' | 'writeArtifact'>;
  bus: Pick<EventBus, 'emit'>;
  sonar: Pick<SonarClient, 'searchIssues' | 'getBranchType'>;
  /** Without it, a repair on a short-lived branch is `inconclusive`, never `yes`. */
  fullScan?: FullScan;
  tirion: Pick<CliTirionAdapter, 'file' | 'parseResult' | 'mapExit'>;
  context: ContextProvider;
  prompts: PromptBuilder;
  changes: ChangeDetector;
  timeoutSec: number;
}

export class TirionRepairService implements RepairService {
  /** Files each started execution may change, from its plan. */
  private readonly started = new Map<string, { files: string[]; at: string }>();
  constructor(private readonly d: RepairServiceDeps) {}

  async prepare(
    plan: RepairPlan,
    ws: Workspace,
    attempt: number,
  ): Promise<Result<{ prompt: RepairPrompt; invocation: TirionInvocation }>> {
    const { runId } = this.d;
    const ctx = await this.d.context.build(plan, ws);
    if (!ctx.ok) return ctx;
    const prompt = this.d.prompts.build(plan, ctx.value, attempt, await this.previousReasons(plan.taskId));
    const invocation: TirionInvocation = {
      executionId: executionIdOf(plan.taskId, attempt, 'repair'),
      taskId: plan.taskId,
      runId,
      attempt,
      workspace: ws,
      prompt,
      timeoutSec: this.d.timeoutSec,
    };
    // A re-run of the same attempt after a crash must not read the result of the earlier process.
    const resultFile = this.d.tirion.file(invocation, 'result.json');
    await mkdir(dirname(resultFile), { recursive: true });
    await rm(resultFile, { force: true });

    const at = new Date().toISOString();
    const saved = await this.record(invocation, { status: 'running', startedAt: at });
    if (!saved.ok) return fail(saved.error);
    this.started.set(invocation.executionId, { files: [...plan.files], at });
    await this.d.bus.emit({
      runId,
      type: 'tirion.started',
      taskId: plan.taskId,
      agentId: 'repair',
      executionId: invocation.executionId,
      status: 'started',
      data: {
        executionId: invocation.executionId,
        attempt,
        promptId: prompt.promptId,
        promptSha256: prompt.sha256,
        contextBytes: ctx.value.bytes,
        redactions: ctx.value.redactions,
      },
    });
    return ok({ prompt, invocation });
  }

  async complete(
    inv: TirionInvocation,
    sup: { status: string; exitCode: number | null; stderr: string },
  ): Promise<RepairExecution> {
    const start = this.started.get(inv.executionId);
    const startedAt = start?.at ?? new Date().toISOString();
    const tirion = this.d.tirion.parseResult(
      this.d.tirion.file(inv, 'result.json'),
      sup.exitCode,
      sup.stderr,
    );
    const judged = this.judge(inv, sup.status, this.d.tirion.mapExit(tirion).error);

    // Checked after failures too: a run that timed out may still have committed or left the plan's files.
    let detection: Detection | undefined;
    let { status, error } = judged;
    try {
      detection = await this.d.changes.detect({
        ws: inv.workspace,
        files: start?.files ?? (await this.plannedFiles(inv.taskId)),
        patchPath: this.d.tirion.file(inv, 'patch'),
      });
    } catch (e) {
      if (status !== 'cancelled' && status !== 'interrupted') {
        status = 'failed';
        error = this.err('ISOLATION_FAILED', 'the worktree could not be checked for changes', inv, {
          cause: e,
        });
      }
    }
    if (detection?.violations.length && status !== 'cancelled' && status !== 'interrupted') {
      status = 'failed';
      error = this.err('CHANGE_OUT_OF_SCOPE', detection.violations.slice(0, 5).join('; '), inv, {
        details: { violations: detection.violations.slice(0, 50), patch: detection.changeSet.patchPath },
      });
    } else if (status === 'succeeded' && !detection?.changeSet.files.length) status = 'no_change';

    const endedAt = new Date().toISOString();
    const changeSet = detection?.changeSet.files.length ? detection.changeSet : undefined;
    const execution: RepairExecution = {
      executionId: inv.executionId,
      taskId: inv.taskId,
      runId: inv.runId,
      attempt: inv.attempt,
      promptId: inv.prompt.promptId,
      status,
      ...(changeSet ? { changeSet } : {}),
      tirion,
      ...(error ? { error } : {}),
      startedAt,
      endedAt,
      durationMs: Date.parse(endedAt) - Date.parse(startedAt),
    };
    await this.record(inv, {
      status,
      startedAt,
      endedAt,
      tirion,
      ...(changeSet ? { patchPath: changeSet.patchPath } : {}),
    });
    this.started.delete(inv.executionId);
    await this.d.bus.emit({
      runId: inv.runId,
      type: 'tirion.finished',
      taskId: inv.taskId,
      agentId: 'repair',
      executionId: inv.executionId,
      status: status === 'succeeded' ? 'succeeded' : status === 'no_change' ? 'info' : 'failed',
      durationMs: execution.durationMs ?? 0,
      ...(error ? { error } : {}),
      data: {
        executionId: inv.executionId,
        result: status,
        exitCode: tirion.exitCode,
        classification: tirion.exitClassification ?? null,
        changedFiles: changeSet?.files.map((f) => f.path) ?? [],
      },
    });
    return execution;
  }

  async checkIssueResolved(
    plan: RepairPlan,
    ws: Workspace,
    analysis: AnalysisResult,
    signal?: AbortSignal,
  ): Promise<IssueResolutionCheck> {
    const say = (resolved: IssueResolutionCheck['resolved'], evidence: string): IssueResolutionCheck => ({
      issueId: plan.issueId,
      taskId: plan.taskId,
      revision: analysis.revision,
      resolved,
      evidence,
    });
    if (analysis.status !== 'success') return say('inconclusive', `the analysis is ${analysis.status}`);
    const known = await this.issues();
    const target = known.find((i) => i.issueId === plan.issueId);
    const component = (target?.raw as Partial<SonarIssue> | undefined)?.component;
    if (!target?.rule || !component) return say('inconclusive', 'the original issue is not stored');

    const listed = await this.branchWithAllIssues(ws, analysis, signal);
    if (!listed.ok) return say('inconclusive', listed.why);
    const where = { branch: listed.branch };
    const r = await this.d.sonar.searchIssues({
      ...where,
      rules: [target.rule],
      componentKeys: [component],
      resolved: false,
    });
    if (!r.ok) return say('inconclusive', `the issue search failed: ${r.error.code}`);
    const open = stillOpen(target, known, r.value.issues);
    const scope = `${target.rule} on ${component} (${Object.entries(where).flat().join(' ')})`;
    if (open) return say('no', `${open.key} is still open at line ${open.line ?? '?'}: ${scope}`);
    if (!r.value.meta.complete) return say('inconclusive', `only part of the issues could be read: ${scope}`);
    return say('yes', `${plan.issueId} is absent; ${r.value.issues.length} other open issue(s) for ${scope}`);
  }

  // ---------------------------------------------------------------- helpers
  /**
   * The absence of an issue proves something only where SonarQube lists all issues. Short-lived branches
   * and pull requests list new issues only, and an unknown branch has "0 issues", so none of them do.
   */
  private async branchWithAllIssues(
    ws: Workspace,
    analysis: AnalysisResult,
    signal?: AbortSignal,
  ): Promise<{ ok: true; branch: string } | { ok: false; why: string }> {
    const branch = analysis.branch ?? ws.branch;
    if (!analysis.pullRequest) {
      const type = await this.d.sonar.getBranchType(branch);
      if (!type.ok) return { ok: false, why: `the branch type could not be read: ${type.error.code}` };
      if (type.value === 'LONG') return { ok: true, branch };
    }
    if (!this.d.fullScan) {
      return { ok: false, why: `SonarQube lists only new issues for ${branch}, and no full scan is set up` };
    }
    const name = fullScanBranch(branch);
    const full = await this.d.fullScan(ws, name, analysis.revision, signal);
    if (full.status !== 'success') return { ok: false, why: `the full scan of ${name} is ${full.status}` };
    const type = await this.d.sonar.getBranchType(name);
    if (!type.ok) return { ok: false, why: `the branch type could not be read: ${type.error.code}` };
    if (type.value === 'LONG') return { ok: true, branch: name };
    return {
      ok: false,
      why: `${name} is not a long-lived branch in SonarQube; set the project's pattern to ${FULL_PATTERN}`,
    };
  }

  /** Supervisor status first: Tirion exits 143 both for its own time limit and for a cancelled run. */
  private judge(
    inv: TirionInvocation,
    supervisor: string,
    exit: NightGuardError | undefined,
  ): { status: RepairExecutionStatus; error?: NightGuardError } {
    if (supervisor === 'cancelled') {
      return { status: 'cancelled', error: this.err('TIRION_INTERRUPTED', 'Tirion was cancelled', inv) };
    }
    if (supervisor === 'timed_out') {
      return {
        status: 'timed_out',
        error: this.err('TIRION_TIMEOUT', 'Tirion was stopped at the limit', inv),
      };
    }
    if (exit) {
      const error = { ...exit, runId: inv.runId, taskId: inv.taskId };
      if (exit.code === 'TIRION_TIMEOUT') return { status: 'timed_out', error };
      if (exit.code === 'TIRION_INTERRUPTED') return { status: 'interrupted', error };
      return { status: 'failed', error };
    }
    if (supervisor !== 'succeeded') {
      return {
        status: 'failed',
        error: this.err('TIRION_FAILED', `the supervisor reported ${supervisor}`, inv),
      };
    }
    return { status: 'succeeded' };
  }

  private err(
    code: Parameters<typeof makeError>[0],
    msg: string,
    inv: TirionInvocation,
    extra: { cause?: unknown; details?: Record<string, unknown> } = {},
  ): NightGuardError {
    return makeError(code, msg, C, 'complete', { runId: inv.runId, taskId: inv.taskId, ...extra });
  }

  private record(
    inv: TirionInvocation,
    r: Omit<TirionExecutionRecord, 'executionId' | 'taskId' | 'runId' | 'attempt'>,
  ) {
    const { executionId, taskId, runId, attempt } = inv;
    return this.d.store.writeArtifact(runId, `tirion/${executionId}.record.json`, {
      executionId,
      taskId,
      runId,
      attempt,
      ...r,
    } satisfies TirionExecutionRecord);
  }

  private async issues(): Promise<MaintenanceIssue[]> {
    const s = await this.d.store.load(this.d.runId);
    return s.ok ? Object.values(s.value.issues) : [];
  }

  /** Only needed when `prepare` ran in another process. No plan means nothing was allowed to change. */
  private async plannedFiles(taskId: TaskId): Promise<string[]> {
    const s = await this.d.store.load(this.d.runId);
    return (s.ok && Object.values(s.value.plans).find((p) => p.taskId === taskId)?.files) || [];
  }

  /** Why the latest attempt was not accepted, for the retry prompt. */
  private async previousReasons(taskId: TaskId): Promise<string[]> {
    const last = (await this.d.store.listHistory({ runId: this.d.runId, taskId })).at(-1);
    if (last?.verification) return last.verification.reasons;
    return last?.error ? [last.error.message] : [];
  }
}

/** F15: the repair attempts of a run or a task, oldest first. Rejects incomplete records. */
export async function repairHistory(
  store: Pick<StateStore, 'listHistory'>,
  q: { runId: RunId; taskId?: TaskId },
): Promise<AttemptRecord[]> {
  const repairs = (await store.listHistory(q)).filter((r) => r.stage === 'repair');
  for (const r of repairs) {
    const absent = (['taskId', 'issueId', 'executionId', 'startedAt', 'endedAt', 'status'] as const).find(
      (k) => !r[k],
    );
    if (absent) throw new Error(`repair history record ${r.executionId} has no ${absent}`);
  }
  return repairs.sort((a, b) => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : 0));
}
