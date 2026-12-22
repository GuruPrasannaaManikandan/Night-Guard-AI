import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { RegressionResult, TestResult } from '../contracts/verification.js';
import { atomicWrite } from '../persistence/atomicWrite.js';

export interface Baseline {
  revision: string;
  available: boolean;
  exitCode: number | null;
  failing: string[];
  perTest: boolean;
}

/** F56 — baseline cached once per run at runs/<runId>/verification/baseline.json. */
export class RegressionVerifier {
  constructor(private readonly baselineFile: (runId: string) => string) {}

  async loadBaseline(runId: string): Promise<Baseline | null> {
    try {
      return JSON.parse(await fs.readFile(this.baselineFile(runId), 'utf8')) as Baseline;
    } catch {
      return null;
    }
  }

  /** Records the baseline from a test run on a clean worktree at baseSha. */
  async recordBaseline(runId: string, baseSha: string, tests: TestResult): Promise<Baseline> {
    const perTest = tests.failingTests !== undefined && tests.summary !== undefined;
    const b: Baseline = {
      revision: baseSha,
      available: tests.status === 'passed' || tests.status === 'failed',
      exitCode: tests.command?.exitCode ?? null,
      failing: tests.failingTests ?? [],
      perTest,
    };
    await fs.mkdir(path.dirname(this.baselineFile(runId)), { recursive: true });
    await atomicWrite(this.baselineFile(runId), JSON.stringify(b, null, 2));
    return b;
  }

  compare(baseline: Baseline | null, candidate: TestResult): RegressionResult {
    const revision = candidate.revision;
    if (!baseline || !baseline.available) {
      return { status: 'unavailable', baselineAvailable: false, newFailures: [], fixed: [], revision };
    }
    if (
      candidate.status === 'unavailable' ||
      candidate.status === 'timed_out' ||
      candidate.status === 'pending'
    ) {
      return {
        status: candidate.status === 'timed_out' ? 'timed_out' : 'unavailable',
        baselineAvailable: true,
        baselineRevision: baseline.revision,
        newFailures: [],
        fixed: [],
        revision,
      };
    }
    const cand = candidate.failingTests ?? [];
    const perTest =
      baseline.perTest &&
      (cand.length > 0 || candidate.status === 'passed' || candidate.summary !== undefined);
    if (!perTest) {
      // exit codes only
      const regressed = baseline.exitCode === 0 && candidate.command?.exitCode !== 0;
      return {
        status: regressed ? 'failed' : 'passed',
        baselineAvailable: false,
        baselineRevision: baseline.revision,
        newFailures: regressed ? ['<exit-code>'] : [],
        fixed: [],
        revision,
      };
    }
    const base = new Set(baseline.failing);
    const now = new Set(cand);
    const newFailures = cand.filter((t) => !base.has(t));
    // a crash with no per-test names but non-zero exit counts as a regression when baseline was green
    if (candidate.status === 'failed' && cand.length === 0 && baseline.exitCode === 0)
      newFailures.push('<runner-failure>');
    const fixed = baseline.failing.filter((t) => !now.has(t));
    return {
      status: newFailures.length ? 'failed' : 'passed',
      baselineAvailable: true,
      baselineRevision: baseline.revision,
      newFailures,
      fixed,
      revision,
    };
  }
}
