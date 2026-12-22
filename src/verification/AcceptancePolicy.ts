import type { VerificationEvidence, VerificationResult } from '../contracts/verification.js';

export type RejectionReason =
  | 'build_failed'
  | 'tests_failed'
  | 'tests_unavailable'
  | 'regression_detected'
  | 'analysis_unavailable'
  | 'quality_gate_failed'
  | 'quality_gate_unavailable'
  | 'issue_not_resolved'
  | 'issue_resolution_inconclusive'
  | 'isolation_violated'
  | 'revision_mismatch';

export interface AcceptanceInput {
  evidence: VerificationEvidence;
  executionId: string;
  /** worktree HEAD revision after staging */ headRevision: string;
}
export interface AcceptancePolicy {
  decide(input: AcceptanceInput): VerificationResult;
}

/**
 * F59/F60 — pure, no I/O. The only input is evidence produced by verifiers; there is no parameter
 * through which an agent or Tirion message can enter.
 */
export class DefaultAcceptancePolicy implements AcceptancePolicy {
  decide({ evidence: e, executionId, headRevision }: AcceptanceInput): VerificationResult {
    const reasons: RejectionReason[] = [];
    const iso = e.isolation;
    if (
      !iso.verified ||
      iso.outOfScopeFiles.length > 0 ||
      iso.defaultBranchShaBefore !== iso.defaultBranchShaAfter
    )
      reasons.push('isolation_violated');

    const buildOk =
      e.build.status === 'passed' || (e.build.status === 'skipped' && e.requirements.build === 'skip');
    if (!buildOk) reasons.push('build_failed');

    if (e.requirements.unitTests !== 'skip' || e.tests.status !== 'skipped') {
      if (e.tests.status === 'unavailable') {
        if (e.requirements.unitTests === 'required') reasons.push('tests_unavailable');
      } else if (e.tests.status !== 'passed') reasons.push('tests_failed');
    }

    if (e.requirements.regression !== 'skip') {
      if (e.regression.newFailures.length > 0 || e.regression.status === 'failed')
        reasons.push('regression_detected');
      else if (e.regression.status !== 'passed' && e.requirements.regression === 'required')
        reasons.push('regression_detected');
    } else if (e.regression.newFailures.length > 0) reasons.push('regression_detected');

    if (e.analysis.status !== 'success') reasons.push('analysis_unavailable');
    if (e.qualityGate.status === 'failed') reasons.push('quality_gate_failed');
    else if (e.qualityGate.status !== 'passed') reasons.push('quality_gate_unavailable');

    if (e.issueResolution.resolved === 'no') reasons.push('issue_not_resolved');
    else if (e.issueResolution.resolved === 'inconclusive') reasons.push('issue_resolution_inconclusive');

    const revs = [
      e.revision,
      e.build.revision,
      e.tests.revision,
      e.regression.revision,
      e.analysis.revision,
      e.issueResolution.revision,
    ];
    if (e.revision !== headRevision || revs.some((r) => r !== headRevision))
      reasons.push('revision_mismatch');

    return {
      taskId: e.taskId,
      executionId,
      revision: e.revision,
      decision: reasons.length === 0 ? 'accepted' : 'rejected',
      reasons: [...new Set(reasons)],
      evidence: e,
      decidedAt: new Date().toISOString(),
    };
  }
}
