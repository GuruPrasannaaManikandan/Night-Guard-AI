import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  err,
  makeError,
  ok,
  type CheckResult,
  type FailureAnalysis,
  type PullRequestRecord,
} from '../../src/contracts/index.js';
import type { GitHubAdapter } from '../../src/integrations/github/GitHubAdapter.js';
import { Diagnoser } from '../../src/pr-monitoring/Diagnoser.js';
import { FailureAnalyzer } from '../../src/pr-monitoring/FailureAnalyzer.js';
import { PrMonitor } from '../../src/pr-monitoring/PrMonitor.js';
import { buildPrSummary } from '../../src/pr-monitoring/PrSummary.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makePr(overrides: Partial<PullRequestRecord> = {}): PullRequestRecord {
  return {
    number: 1,
    title: 'Fix util',
    head: 'feat/util',
    base: 'main',
    author: 'dev',
    state: 'open',
    draft: false,
    headSha: 'aaa111',
    updatedAt: '2026-12-22T01:00:00.000Z',
    ...overrides,
  };
}

describe('F16-F19, F23 — PR Monitoring, Failure Analysis, Diagnosis & Summary', () => {
  it('F16: diffs PR lifecycle (opened -> updated -> closed) and preserves snapshot on API failure', async () => {
    const dir = createTempDir('ng-pr-mon-');
    const snapshotPath = join(dir, 'pr-snapshot.json');

    const pr1Open = makePr({ number: 5, headSha: 'sha1', updatedAt: '2026-12-22T01:00:00.000Z', state: 'open' });
    const pr1Pushed = makePr({ number: 5, headSha: 'sha2', updatedAt: '2026-12-22T01:05:00.000Z', state: 'open' });
    const pr1Closed = makePr({ number: 5, headSha: 'sha2', updatedAt: '2026-12-22T01:10:00.000Z', state: 'closed' });

    const listPullRequests = vi
      .fn()
      .mockResolvedValueOnce(ok([pr1Open]))
      .mockResolvedValueOnce(ok([pr1Pushed]))
      .mockResolvedValueOnce(ok([pr1Closed]))
      .mockResolvedValueOnce(
        err(
          makeError({
            code: 'GITHUB_UNAVAILABLE',
            category: 'external_service',
            message: '502 Bad Gateway',
            component: 'integrations/github',
            operation: 'listPullRequests',
            retryable: true,
          }),
        ),
      );

    const fakeGh = { listPullRequests, getChecks: vi.fn().mockResolvedValue(ok([])) } as unknown as GitHubAdapter;
    const monitor = new PrMonitor(fakeGh);

    const p1 = await monitor.poll('acme/demo', { snapshotPath });
    expect(p1.ok).toBe(true);
    if (p1.ok) expect(p1.value.events.map((e) => e.type)).toEqual(['opened']);

    const p2 = await monitor.poll('acme/demo', { snapshotPath });
    expect(p2.ok).toBe(true);
    if (p2.ok) expect(p2.value.events.map((e) => e.type)).toEqual(['updated']);

    const p3 = await monitor.poll('acme/demo', { snapshotPath });
    expect(p3.ok).toBe(true);
    if (p3.ok) expect(p3.value.events.map((e) => e.type)).toEqual(['closed']);

    const snapshotBeforeError = readFileSync(snapshotPath, 'utf8');

    const p4 = await monitor.poll('acme/demo', { snapshotPath });
    expect(p4.ok).toBe(false);
    if (!p4.ok) expect(p4.error.code).toBe('GITHUB_UNAVAILABLE');

    // Snapshot must NOT be overwritten with an empty PR list on API error
    expect(readFileSync(snapshotPath, 'utf8')).toBe(snapshotBeforeError);
  });

  it('F18: extracts failing step and last 200 lines; returns retrieval=unavailable when log fetch fails', async () => {
    const failingCheck: CheckResult = {
      name: 'CI / unit-tests',
      checkRunId: 501,
      status: 'failure',
    };

    const fakeLog = [
      '2026-12-22T01:00:01Z ##[group]Run npm test',
      '2026-12-22T01:00:02Z Running tests...',
      '2026-12-22T01:00:03Z ##[error]NIGHTGUARD_MARKER_FAILURE: expected 2 to equal 3',
      '2026-12-22T01:00:04Z Process completed with exit code 1.',
    ].join('\n');

    const okGh = { getJobLog: vi.fn().mockResolvedValue(ok(fakeLog)) } as unknown as GitHubAdapter;
    const analyzer = new FailureAnalyzer(okGh);
    const analysis = await analyzer.analyze(failingCheck, { sha: 'abc123', prNumber: 5 });

    expect(analysis.retrieval).toBe('complete');
    expect(analysis.failingStep).toBe('Run npm test');
    expect(analysis.logExcerpt).toContain('NIGHTGUARD_MARKER_FAILURE');

    const failGh = {
      getJobLog: vi.fn().mockResolvedValue(
        err(
          makeError({
            code: 'GITHUB_FORBIDDEN',
            category: 'permission',
            message: 'Missing Actions: read',
            component: 'integrations/github',
            operation: 'getJobLog',
            retryable: false,
          }),
        ),
      ),
    } as unknown as GitHubAdapter;

    const failAnalyzer = new FailureAnalyzer(failGh);
    const unavailable = await failAnalyzer.analyze(failingCheck, { sha: 'abc123', prNumber: 5 });
    expect(unavailable.retrieval).toBe('unavailable');
    expect(unavailable.reason).toContain('Actions: read');
  });

  it('F19: produces grounded diagnosis and rejects confirmedCause without evidenceRefs', async () => {
    const analysis: FailureAnalysis = {
      prNumber: 5,
      sha: 'abc123',
      check: { name: 'build', checkRunId: 10, status: 'failure' },
      failingStep: 'Run npm run build',
      logExcerpt: 'line1\nsrc/math.ts(4,5): error TS2322: Type string is not assignable to number.\nline3',
      retrieval: 'complete',
    };

    // Deterministic diagnosis
    const det = new Diagnoser();
    const detRes = await det.diagnose(analysis);
    expect(detRes.ok).toBe(true);
    if (detRes.ok) {
      expect(detRes.value.observedError).toContain('TS2322');
      expect(detRes.value.evidenceRefs).toContain('log:L2');
      expect(detRes.value.hypotheses.every((h) => h.evidenceRefs.length > 0)).toBe(true);
    }

    // Stubbed LLM returning invalid confirmedCause without evidenceRefs MUST fail validation
    const badLlm = new Diagnoser({
      llmDiagnose: async () => ({
        observedError: 'error TS2322',
        evidenceRefs: [],
        hypotheses: [{ text: 'Type mismatch', confidence: 0.9, evidenceRefs: ['log:L2'] }],
        confirmedCause: 'Guessed cause without evidence',
      }),
    });
    const badRes = await badLlm.diagnose(analysis);
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) {
      expect(badRes.error.code).toBe('AGENT_MESSAGE_INVALID');
    }
  });

  it('F23: builds PR summaries for passing, failing, and pending PRs without labelling pending as success', () => {
    const passingPr = makePr({
      number: 1,
      checks: [{ name: 'test', checkRunId: 1, status: 'success' }],
    });
    const failingPr = makePr({
      number: 2,
      checks: [{ name: 'test', checkRunId: 2, status: 'failure' }],
    });
    const pendingPr = makePr({
      number: 3,
      checks: [
        { name: 'build', checkRunId: 3, status: 'success' },
        { name: 'test', checkRunId: 4, status: 'pending' },
      ],
    });

    const sPass = buildPrSummary({ pr: passingPr });
    expect(sPass.outcome).toBe('succeeded');
    expect(sPass.unresolved).toHaveLength(0);

    const sFail = buildPrSummary({ pr: failingPr });
    expect(sFail.outcome).toBe('failed');
    expect(sFail.repairs[0]?.status).toBe('not_attempted');
    expect(sFail.unresolved.length).toBeGreaterThan(0);

    const sPend = buildPrSummary({ pr: pendingPr });
    expect(sPend.outcome).toBe('pending');
    expect(sPend.outcome).not.toBe('succeeded');
    expect(sPend.verification.find((v) => v.name === 'test')?.status).toBe('pending');
  });
});
