import type {
  Diagnosis,
  FailureAnalysis,
  Outcome,
  PrSummary,
  PullRequestRecord,
} from '../contracts/index.js';

export interface BuildPrSummaryInput {
  pr: PullRequestRecord;
  failures?: FailureAnalysis[];
  diagnosis?: Diagnosis;
  repairs?: PrSummary['repairs'];
  changedFiles?: string[];
}

export function buildPrSummary(input: BuildPrSummaryInput): PrSummary {
  const { pr } = input;
  const failures = input.failures ?? [];
  const checks = pr.checks ?? [];
  const verification = checks.map((c) => ({
    name: c.name,
    status: c.status,
  }));

  const failingChecks = checks.filter((c) => c.status === 'failure');
  const pendingChecks = checks.filter((c) => c.status === 'pending');

  const unresolved: string[] = [];
  for (const f of failures) {
    unresolved.push(
      f.retrieval === 'unavailable'
        ? `${f.check.name}: log unavailable (${f.reason ?? 'unknown'})`
        : `${f.check.name}: failed${f.failingStep ? ` at step "${f.failingStep}"` : ''}`,
    );
  }
  for (const fc of failingChecks) {
    const alreadyListed = failures.some((f) => f.check.checkRunId === fc.checkRunId);
    if (!alreadyListed) {
      unresolved.push(`${fc.name}: check failed`);
    }
  }
  for (const pc of pendingChecks) {
    unresolved.push(`${pc.name}: pending`);
  }

  let outcome: Outcome;
  if (failingChecks.length > 0 || failures.length > 0) {
    outcome = 'failed';
  } else if (pendingChecks.length > 0) {
    // Pending items are ALWAYS labelled 'pending', never 'success' (F23 requirement)
    outcome = 'pending';
  } else if (checks.length > 0 && checks.every((c) => c.status === 'success' || c.status === 'skipped')) {
    outcome = 'succeeded';
  } else {
    outcome = 'not_attempted';
  }

  const repairs: PrSummary['repairs'] =
    input.repairs ??
    (failures.length > 0 || failingChecks.length > 0
      ? [
          {
            status: 'not_attempted',
            reason: 'Automated PR repair (F20-F22) is deferred (P2).',
          },
        ]
      : []);

  return {
    pr,
    failures,
    ...(input.diagnosis ? { diagnosis: input.diagnosis } : {}),
    repairs,
    changedFiles: input.changedFiles ?? [],
    verification,
    unresolved,
    outcome,
  };
}
