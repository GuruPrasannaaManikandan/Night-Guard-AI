import { makeError, NightGuardFailure } from '../core/errors.js';
import type { CheckContext } from '../verification/BuildVerifier.js';
import { testId, type TestRunResult } from '../verification/testOutput.js';

export const FLAKY_HARD_MAX_RERUNS = 20;
export interface FlakyConfig {
  maxReruns: number;
  minRuns: number;
}
export interface FlakinessVerdict {
  testId: string;
  passes: number;
  failures: number;
  total: number;
  verdict: 'stable_pass' | 'stable_fail' | 'flaky' | 'insufficient_evidence';
}

/** Runs the test command once; supplied by TestVerifier.run. */
export type RunTests = (id: string) => Promise<TestRunResult>;

/**
 * F24–F26 (P1). F27–F30 are P2 deferred: report them as `not_attempted`.
 */
export class FlakyTestAnalyzer {
  static readonly DEFERRED = ['F27', 'F28', 'F29', 'F30'] as const;
  constructor(private readonly cfg: FlakyConfig) {}

  /** F24 — failing test ids from one run; a crashed / empty run yields none and is reported via runnerStatus. */
  detect(run: TestRunResult): string[] {
    return run.tests.filter((t) => t.status === 'failed').map(testId);
  }

  /** F25 — exactly `limit` executions, each with its own executionId. */
  async rerun(
    run: RunTests,
    ctx: Pick<CheckContext, 'executionId'>,
    limit = this.cfg.maxReruns,
  ): Promise<TestRunResult[]> {
    const n = Math.min(Math.max(0, limit), FLAKY_HARD_MAX_RERUNS);
    if (limit > FLAKY_HARD_MAX_RERUNS) {
      throw new NightGuardFailure(
        makeError(
          'RETRY_LIMIT_EXCEEDED',
          `rerun limit ${limit} exceeds hard max ${FLAKY_HARD_MAX_RERUNS}`,
          'testing-analysis/FlakyTestAnalyzer',
          'rerun',
        ),
      );
    }
    const out: TestRunResult[] = [];
    for (let i = 1; i <= n; i++) {
      const r = await run(`rerun-${i}`);
      out.push({ ...r, executionId: `${ctx.executionId}:rerun-${i}` });
    }
    if (out.length !== n)
      throw new NightGuardFailure(
        makeError(
          'RETRY_LIMIT_EXCEEDED',
          'rerun counter mismatch',
          'testing-analysis/FlakyTestAnalyzer',
          'rerun',
        ),
      );
    return out;
  }

  /** F26 — flaky only if both passes and failures > 0 and runs ≥ minRuns. Crashed runs are not evidence. */
  analyse(testIds: string[], runs: TestRunResult[]): FlakinessVerdict[] {
    const valid = runs.filter((r) => r.runnerStatus === 'ok');
    return testIds.map((id) => {
      let passes = 0,
        failures = 0;
      for (const r of valid) {
        const t = r.tests.find((x) => testId(x) === id);
        if (t?.status === 'passed') passes++;
        else if (t?.status === 'failed') failures++;
      }
      const total = passes + failures;
      const verdict: FlakinessVerdict['verdict'] =
        total < this.cfg.minRuns
          ? 'insufficient_evidence'
          : passes > 0 && failures > 0
            ? 'flaky'
            : failures === 0
              ? 'stable_pass'
              : 'stable_fail';
      return { testId: id, passes, failures, total, verdict };
    });
  }
}
