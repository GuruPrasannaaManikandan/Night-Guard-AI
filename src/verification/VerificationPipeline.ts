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
  IssueResolutionCheck,
  QualityGateResult,
  RegressionResult,
  TestResult,
  VerificationEvidence,
  VerificationResult,
} from '../contracts/verification.js';
import type { Workspace } from '../contracts/workspace.js';
import type { WorkspaceManager } from '../workspace/WorkspaceManager.js';
import type { AcceptancePolicy } from './AcceptancePolicy.js';
import { verificationArtifactPath } from './artifacts.js';
import type { BuildVerifier, CheckContext } from './BuildVerifier.js';
import type { RegressionVerifier } from './RegressionVerifier.js';
import type { TestVerifier } from './TestVerifier.js';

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
  /** Chetan: RepairService.checkIssueResolved. */
  checkIssueResolved(
    plan: RepairPlan,
    ws: Workspace,
    analysis: AnalysisResult,
  ): Promise<IssueResolutionCheck>;
  policy: AcceptancePolicy;
  commands: { build?: string; test?: string; timeoutSec: number };
  runsDir: string;
  /** Open PR for the task branch, if any: enables Sonar's pull_request analysis fallback. */
  pullRequestFor?: (ws: Workspace) => Promise<{ key: string; base: string } | undefined>;
}

export class VerificationPipeline {
  constructor(private readonly d: PipelineDeps) {}

  /**
   * F56: the baseline is recorded once per run (cached at verification/baseline.json) by running the test
   * command in a clean checkout of the task's base SHA, never in the target's main checkout.
   */
  private async baseline(runId: string, ws: Workspace, ctx: CheckContext, signal?: AbortSignal) {
    const cached = await this.d.regression.loadBaseline(runId);
    if (cached || !this.d.commands.test || !this.d.workspace.withCleanCheckout) return cached;
    const test = this.d.commands.test;
    const tests = await this.d.workspace.withCleanCheckout(ws.baseSha, (dir) =>
      this.d.tests.verify(
        test,
        { ...ctx, cwd: dir, revision: ws.baseSha, executionId: `${ctx.executionId}-baseline` },
        signal,
      ),
    );
    return this.d.regression.recordBaseline(runId, ws.baseSha, tests);
  }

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
    const skipped = (reason: string) => ({ status: 'skipped' as const, reason, revision });
    const noRegression: RegressionResult = {
      status: 'skipped',
      baselineAvailable: false,
      newFailures: [],
      fixed: [],
      revision,
    };

    let evidence: VerificationEvidence;
    if (!isolation.verified) {
      // ISOLATION_FAILED: no further checks, no scanner run (doc 03 §2.5)
      evidence = {
        taskId,
        revision,
        requirements: plan.verification,
        isolation,
        build: skipped('isolation failed'),
        tests: skipped('isolation failed'),
        regression: noRegression,
        analysis: { status: 'unavailable', projectKey: '', revision },
        qualityGate: { status: 'unavailable', conditions: [], retrievedAt: new Date().toISOString() },
        issueResolution: {
          issueId: plan.issueId,
          taskId,
          revision,
          resolved: 'inconclusive',
          evidence: 'not checked: isolation failed',
        },
      };
    } else {
      const build = await this.d.build.verify(
        plan.verification.build === 'skip' ? undefined : this.d.commands.build,
        ctx,
        signal,
      );
      await emit('verify.build', { status: build.status, revision, log: build.command?.stdoutPath });
      const tests: TestResult =
        plan.verification.unitTests === 'skip'
          ? skipped('not required by plan')
          : await this.d.tests.verify(this.d.commands.test, ctx, signal);
      await emit('verify.tests', { status: tests.status, revision, summary: tests.summary });
      const regression =
        plan.verification.regression === 'skip'
          ? noRegression
          : this.d.regression.compare(await this.baseline(runId, ws, ctx, signal), tests);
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
      const issueResolution = await this.d.checkIssueResolved(plan, ws, analysis);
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
