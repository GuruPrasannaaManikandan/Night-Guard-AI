/**
 * VerificationPipeline — doc 03 §2, F54–F60 for one execution. Reports facts; never decides the next task
 * state. The VerificationResult is persisted as artifact verification/<executionId>/result.json: PrService's
 * guard and RecoveryService's reconcile_pr read it from there.
 */
import path from 'node:path';
import { executionIdOf } from '../contracts/ids.js';
import type { EventBus } from '../contracts/events.js';
import type { RepairPlan } from '../contracts/maintenance.js';
import type { StateStore } from '../contracts/persistence.js';
import type { RepairExecution } from '../contracts/repair.js';
import type { BranchInfo } from '../contracts/repository.js';
import type {
  AnalysisResult,
  BuildResult,
  IssueResolutionCheck,
  QualityGateResult,
  RegressionResult,
  TestResult,
  VerificationEvidence,
  VerificationResult,
} from '../contracts/verification.js';
import type { Workspace } from '../contracts/workspace.js';
import { makeError, NightGuardFailure } from '../core/errors.js';
import type { WorkspaceManager } from '../workspace/WorkspaceManager.js';
import type { AcceptancePolicy } from './AcceptancePolicy.js';
import { verificationArtifactPath } from './artifacts.js';
import type { BuildVerifier, CheckContext } from './BuildVerifier.js';
import type { Baseline, RegressionVerifier } from './RegressionVerifier.js';
import type { TestVerifier } from './TestVerifier.js';

const C = 'verification/VerificationPipeline';

export interface PipelineDeps {
  store: Pick<StateStore, 'writeArtifact'>;
  bus: Pick<EventBus, 'emit'>;
  workspace: Pick<WorkspaceManager, 'verifyIsolation' | 'worktreeRevision'> & {
    /** F56: run `fn` in a clean detached checkout of `baseSha` (WorkspaceManager.withCleanCheckout). */
    withCleanCheckout?<T>(baseSha: string, fn: (dir: string) => Promise<T>): Promise<T>;
  };
  /** Branch info recorded at run start (Agneay's BranchDetector): the "before" for the isolation check. */
  branchAtStart: () => Promise<BranchInfo>;
  build: BuildVerifier;
  tests: TestVerifier;
  regression: RegressionVerifier;
  analysis: {
    analyse(
      cwd: string,
      branch: string,
      revision: string,
      logDir: string,
      signal?: AbortSignal,
      pr?: { key: string; base: string },
    ): Promise<{
      analysis: AnalysisResult;
      qualityGate: QualityGateResult;
    }>;
  };
  /** Chetan: RepairService.checkIssueResolved. It may scan once more, so it can be cancelled too. */
  checkIssueResolved(
    plan: RepairPlan,
    ws: Workspace,
    analysis: AnalysisResult,
    signal?: AbortSignal,
  ): Promise<IssueResolutionCheck>;
  policy: AcceptancePolicy;
  /** `install` undefined: detected from the lockfile; '' never installs (BuildVerifier.install). */
  commands: { build?: string; test?: string; install?: string; timeoutSec: number };
  runsDir: string;
  /** Open PR for the task branch, if any: enables Sonar's pull_request analysis fallback. */
  pullRequestFor?: (ws: Workspace) => Promise<{ key: string; base: string } | undefined>;
}

export class VerificationPipeline {
  /** Baseline runs in progress, so that tasks verified at the same time share one. */
  private readonly baselines = new Map<string, Promise<Baseline | null>>();
  constructor(private readonly d: PipelineDeps) {}

  /**
   * F56: the baseline is recorded once per run (cached at verification/baseline.json) by running the test
   * command in a clean checkout of the task's base SHA, never in the target's main checkout.
   */
  private async baseline(runId: string, ws: Workspace, ctx: CheckContext, signal?: AbortSignal) {
    const cached = await this.d.regression.loadBaseline(runId);
    if (cached) return cached;
    let running = this.baselines.get(runId);
    if (!running) {
      running = this.runBaseline(runId, ws, ctx, signal).finally(() => this.baselines.delete(runId));
      this.baselines.set(runId, running);
    }
    return running;
  }

  private async runBaseline(
    runId: string,
    ws: Workspace,
    ctx: CheckContext,
    signal?: AbortSignal,
  ): Promise<Baseline | null> {
    const { test, install } = this.d.commands;
    if (!test || !this.d.workspace.withCleanCheckout) return null;
    const tests = await this.d.workspace.withCleanCheckout(ws.baseSha, async (cwd) => {
      const at: CheckContext = {
        ...ctx,
        cwd,
        logDir: path.join(ctx.logDir, 'baseline'),
        revision: ws.baseSha,
        executionId: `${ctx.executionId}-baseline`,
      };
      return (await this.d.build.install(install, at, signal)) ? null : this.d.tests.verify(test, at, signal);
    });
    // Without an answer (registry down, timeout) nothing is kept: the next task tries again.
    if (tests?.status !== 'passed' && tests?.status !== 'failed') return null;
    return this.d.regression.recordBaseline(runId, ws.baseSha, tests);
  }

  /** Rejects when `signal` aborts: the running command is ended and no result is stored. */
  async verify(
    execution: RepairExecution,
    plan: RepairPlan,
    ws: Workspace,
    signal?: AbortSignal,
  ): Promise<VerificationResult> {
    const { runId, taskId } = execution;
    // `execution` is the RepairExecution (x-…-repair). The engine records the verify stage's id on the task
    // (`task.lastExecutionId`), and that is where PrService and recovery look the result up.
    const executionId = executionIdOf(taskId, execution.attempt, 'verify');
    const emit = (type: Parameters<PipelineDeps['bus']['emit']>[0]['type'], data: Record<string, unknown>) =>
      this.d.bus.emit({ runId, type, taskId, agentId: 'verifier', executionId, status: 'info', data });

    const logDir = path.join(this.d.runsDir, runId, 'verification', executionId);
    const isolation = await this.d.workspace.verifyIsolation(ws, await this.d.branchAtStart(), plan.files);
    const revision = await this.d.workspace.worktreeRevision(ws);
    const ctx: CheckContext = {
      cwd: ws.path,
      revision,
      logDir,
      executionId,
      timeoutSec: this.d.commands.timeoutSec,
    };
    const stopIfCancelled = () => {
      if (!signal?.aborted) return;
      throw new NightGuardFailure(
        makeError('COMMAND_TIMEOUT', 'the verification was cancelled', C, 'verify', { runId, taskId }),
      );
    };
    const skipped = (reason: string) => ({ status: 'skipped' as const, reason, revision });
    const noRegression: RegressionResult = {
      status: 'skipped',
      baselineAvailable: false,
      newFailures: [],
      fixed: [],
      revision,
    };

    /** The repair is rejected already: no further checks and no scanner run. */
    const notChecked = (why: string, build: BuildResult, tests: TestResult): VerificationEvidence => ({
      taskId,
      revision,
      requirements: plan.verification,
      isolation,
      build,
      tests,
      regression: noRegression,
      analysis: { status: 'unavailable', projectKey: '', revision },
      qualityGate: { status: 'unavailable', conditions: [], retrievedAt: new Date().toISOString() },
      issueResolution: {
        issueId: plan.issueId,
        taskId,
        revision,
        resolved: 'inconclusive',
        evidence: `not checked: ${why}`,
      },
    });

    let evidence: VerificationEvidence;
    const needsCommands =
      (plan.verification.build !== 'skip' && this.d.commands.build) ||
      (plan.verification.unitTests !== 'skip' && this.d.commands.test);
    const notInstalled =
      isolation.verified && needsCommands
        ? await this.d.build.install(this.d.commands.install, ctx, signal)
        : undefined;
    stopIfCancelled();
    if (!isolation.verified) {
      // ISOLATION_FAILED (doc 03 §2.5)
      const why = 'isolation failed';
      evidence = notChecked(why, skipped(why), skipped(why));
    } else if (notInstalled) {
      const reason = notInstalled.reason ?? 'dependencies could not be installed';
      await emit('verify.build', {
        status: 'failed',
        revision,
        reason,
        log: notInstalled.command?.stdoutPath,
      });
      evidence = notChecked(
        reason,
        { ...notInstalled, status: 'failed' },
        { status: 'unavailable', reason, revision },
      );
    } else {
      const build = await this.d.build.verify(
        plan.verification.build === 'skip' ? undefined : this.d.commands.build,
        ctx,
        signal,
      );
      stopIfCancelled();
      await emit('verify.build', { status: build.status, revision, log: build.command?.stdoutPath });
      const tests: TestResult =
        plan.verification.unitTests === 'skip'
          ? skipped('not required by plan')
          : await this.d.tests.verify(this.d.commands.test, ctx, signal);
      stopIfCancelled();
      await emit('verify.tests', { status: tests.status, revision, summary: tests.summary });
      const regression =
        plan.verification.regression === 'skip'
          ? noRegression
          : this.d.regression.compare(await this.baseline(runId, ws, ctx, signal), tests);
      stopIfCancelled();
      await emit('verify.regression', {
        status: regression.status,
        revision,
        newFailures: regression.newFailures,
      });
      const { analysis, qualityGate } = await this.d.analysis.analyse(
        ws.path,
        ws.branch,
        revision,
        logDir,
        signal,
        await this.d.pullRequestFor?.(ws),
      );
      stopIfCancelled();
      await emit('verify.analysis', {
        status: analysis.status,
        revision,
        ceTaskId: analysis.ceTaskId,
        analysisId: analysis.analysisId,
      });
      await emit('verify.quality_gate', {
        status: qualityGate.status,
        revision,
        sonarStatus: qualityGate.sonarStatus,
      });
      const issueResolution = await this.d.checkIssueResolved(plan, ws, analysis, signal);
      stopIfCancelled();
      await emit('verify.issue_resolution', {
        status: issueResolution.resolved,
        revision,
        evidence: issueResolution.evidence,
      });
      evidence = {
        taskId,
        revision,
        requirements: plan.verification,
        isolation,
        build,
        tests,
        regression,
        analysis,
        qualityGate,
        issueResolution,
      };
    }

    const headRevision = await this.d.workspace.worktreeRevision(ws);
    const result = this.d.policy.decide({ evidence, executionId, headRevision });
    const saved = await this.d.store.writeArtifact(runId, verificationArtifactPath(executionId), result);
    if (!saved.ok) throw new Error(`could not persist VerificationResult: ${saved.error.message}`);
    await this.d.bus.emit({
      runId,
      type: 'verify.decision',
      taskId,
      agentId: 'verifier',
      executionId,
      status: result.decision === 'accepted' ? 'succeeded' : 'failed',
      data: { decision: result.decision, reasons: result.reasons },
    });
    return result;
  }
}
