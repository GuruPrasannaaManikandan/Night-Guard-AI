import path from 'node:path';
import type { RunId } from '../contracts/common.js';
import type { RepairPlan } from '../contracts/maintenance.js';
import type { RepairExecution, Workspace } from '../contracts/repair.js';
import type { AnalysisResult, IssueResolutionCheck, QualityGateResult, VerificationEvidence, VerificationResult } from '../contracts/verification.js';
import type { FileStateStore } from '../persistence/FileStateStore.js';
import type { WorkspaceManager } from '../workspace/WorkspaceManager.js';
import type { AcceptancePolicy } from './AcceptancePolicy.js';
import type { BuildVerifier, CheckContext } from './BuildVerifier.js';
import type { RegressionVerifier } from './RegressionVerifier.js';
import type { TestVerifier } from './TestVerifier.js';

export interface PipelineDeps {
  store: FileStateStore;
  workspace: Pick<WorkspaceManager, 'snapshot' | 'verifyIsolation' | 'worktreeRevision'>;
  build: BuildVerifier; tests: TestVerifier; regression: RegressionVerifier;
  analysis: { analyse(cwd: string, branch: string, revision: string, logDir: string, signal?: AbortSignal): Promise<{ analysis: AnalysisResult; qualityGate: QualityGateResult }> };
  /** Chetan: RepairService.checkIssueResolved */
  checkIssueResolved(plan: RepairPlan, revision: string, analysis: AnalysisResult): Promise<IssueResolutionCheck>;
  policy: AcceptancePolicy;
  commands: { build?: string; test?: string; timeoutSec: number };
  runsDir: string;
}

/** Orchestrates F54–F60 for one execution. Reports facts; never decides the next task state. */
export class VerificationPipeline {
  constructor(private readonly d: PipelineDeps) {}

  async verify(runId: RunId, execution: RepairExecution, plan: RepairPlan, ws: Workspace, before: { porcelain: string; defaultSha: string }, signal?: AbortSignal): Promise<VerificationResult> {
    const { store } = this.d;
    const emit = (type: string, data: Record<string, unknown>) =>
      store.appendEvent({ runId, type, taskId: execution.taskId, agentId: 'verifier', executionId: execution.executionId, status: 'info', data });

    const logDir = path.join(this.d.runsDir, runId, 'verification', execution.executionId);
    const isolation = await this.d.workspace.verifyIsolation(ws, before, plan.files);
    const revision = await this.d.workspace.worktreeRevision(ws);
    const ctx: CheckContext = { cwd: ws.path, revision, logDir, executionId: execution.executionId, timeoutSec: this.d.commands.timeoutSec };

    let evidence: VerificationEvidence;
    const na = { status: 'skipped' as const, reason: 'isolation failed', revision };
    if (!isolation.verified) {
      // ISOLATION_FAILED: no further checks, no scanner run
      evidence = {
        taskId: execution.taskId, revision, requirements: plan.verification, isolation,
        build: na, tests: na, regression: { status: 'skipped', baselineAvailable: false, newFailures: [], fixed: [], revision },
        analysis: { status: 'unavailable', projectKey: '', revision }, qualityGate: { status: 'unavailable', conditions: [], retrievedAt: new Date().toISOString() },
        issueResolution: { issueId: plan.issueId, taskId: execution.taskId, revision, resolved: 'inconclusive', evidence: 'not checked: isolation failed' },
      };
    } else {
      const build = await this.d.build.verify(plan.verification.build === 'skip' ? undefined : this.d.commands.build, ctx, signal);
      await emit('verify.build', { status: build.status, revision, log: build.command?.stdoutPath });
      const tests = plan.verification.unitTests === 'skip'
        ? { status: 'skipped' as const, reason: 'not required by plan', revision }
        : await this.d.tests.verify(this.d.commands.test, ctx, signal);
      await emit('verify.tests', { status: tests.status, revision, summary: tests.summary });
      const regression = plan.verification.regression === 'skip'
        ? { status: 'skipped' as const, baselineAvailable: false, newFailures: [], fixed: [], revision }
        : this.d.regression.compare(await this.d.regression.loadBaseline(runId), tests);
      await emit('verify.regression', { status: regression.status, revision, newFailures: regression.newFailures });
      const { analysis, qualityGate } = await this.d.analysis.analyse(ws.path, ws.branch, revision, logDir, signal);
      await emit('verify.analysis', { status: analysis.status, revision, ceTaskId: analysis.ceTaskId, analysisId: analysis.analysisId });
      await emit('verify.quality_gate', { status: qualityGate.status, revision, sonarStatus: qualityGate.sonarStatus });
      const issueResolution = await this.d.checkIssueResolved(plan, revision, analysis);
      evidence = { taskId: execution.taskId, revision, requirements: plan.verification, isolation, build, tests, regression, analysis, qualityGate, issueResolution };
    }

    const headRevision = await this.d.workspace.worktreeRevision(ws);
    const result = this.d.policy.decide({ evidence, executionId: execution.executionId, headRevision });
    await store.update(runId, (s) => { s.verifications = { ...(s.verifications ?? {}), [execution.executionId]: result }; });
    await store.appendEvent({ runId, type: 'verify.decision', taskId: execution.taskId, agentId: 'verifier', executionId: execution.executionId, status: result.decision === 'accepted' ? 'succeeded' : 'failed', data: { decision: result.decision, reasons: result.reasons } });
    return result;
  }
}
