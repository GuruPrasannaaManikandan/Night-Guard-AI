import { promises as fs } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CommandResult, TestResult } from '../../src/contracts/verification.js';
import { FlakyTestAnalyzer } from '../../src/testing-analysis/FlakyTestAnalyzer.js';
import { BuildVerifier } from '../../src/verification/BuildVerifier.js';
import type { CommandRunner, CommandSpec } from '../../src/verification/CommandRunner.js';
import { mapQualityGate } from '../../src/verification/QualityGate.js';
import { RegressionVerifier } from '../../src/verification/RegressionVerifier.js';
import {
  parseReportTask,
  SonarAnalysis,
  type SonarClientPort,
} from '../../src/verification/SonarAnalysis.js';
import {
  parseJUnit,
  parseSummaryLine,
  toTestRunResult,
  type TestRunResult,
} from '../../src/verification/testOutput.js';
import { tmpDir } from '../helpers/deeraj.js';

const JUNIT = `<?xml version="1.0"?><testsuites><testsuite name="math">
<testcase classname="math" name="adds"/>
<testcase classname="math" name="divides &amp; conquers"><failure message="expected 2 &lt; 1">trace</failure></testcase>
<testcase classname="math" name="later"><skipped/></testcase></testsuite></testsuites>`;

async function cmd(
  exitCode: number | null,
  stdout = '',
  extra: Partial<CommandResult> = {},
): Promise<CommandResult> {
  const d = tmpDir();
  const p = path.join(d, 'o.log');
  await fs.writeFile(p, stdout);
  return {
    command: 'x',
    cwd: d,
    exitCode,
    durationMs: 1,
    stdoutPath: p,
    stderrPath: p,
    timedOut: false,
    ...extra,
  };
}
const fakeRunner = (exitCode: number | null, timedOut = false): CommandRunner & { calls: CommandSpec[] } => {
  const calls: CommandSpec[] = [];
  return {
    calls,
    run: async (s) => {
      calls.push(s);
      return cmd(exitCode, '', { timedOut });
    },
  };
};
const ctx = { cwd: '.', revision: 'r', logDir: tmpDir(), executionId: 'x', timeoutSec: 5 };

describe('Build (F54)', () => {
  it('passed / failed / timed_out / skipped', async () => {
    expect((await new BuildVerifier(fakeRunner(0)).verify('npm run build', ctx)).status).toBe('passed');
    expect((await new BuildVerifier(fakeRunner(2)).verify('npm run build', ctx)).status).toBe('failed');
    expect((await new BuildVerifier(fakeRunner(null, true)).verify('npm run build', ctx)).status).toBe(
      'timed_out',
    );
    expect(await new BuildVerifier(fakeRunner(0)).verify(undefined, ctx)).toMatchObject({
      status: 'skipped',
      reason: 'no build command configured or detected',
    });
  });
});

describe('Test output parsing (F24, F55)', () => {
  it('parses JUnit', () => {
    expect(parseJUnit(JUNIT)).toEqual([
      { suite: 'math', name: 'adds', status: 'passed' },
      { suite: 'math', name: 'divides & conquers', status: 'failed', errorMessage: 'expected 2 < 1' },
      { suite: 'math', name: 'later', status: 'skipped' },
    ]);
  });
  it('parses vitest and jest summary lines', () => {
    expect(parseSummaryLine('\x1b[2m Tests \x1b[22m 1 failed | 4 passed | 2 skipped (7)')).toEqual({
      passed: 4,
      failed: 1,
      skipped: 2,
    });
    // `node --test`, as demo-target runs it
    expect(parseSummaryLine('ℹ tests 26\nℹ suites 0\nℹ pass 25\nℹ fail 1\nℹ skipped 0\nℹ todo 0\n')).toEqual({
      passed: 25,
      failed: 1,
      skipped: 0,
    });
    expect(parseSummaryLine('Tests:       2 failed, 10 passed, 12 total')).toEqual({
      passed: 10,
      failed: 2,
      skipped: 0,
    });
  });
  it('missing output is never "all passed"; crash is crashed', async () => {
    expect((await toTestRunResult('e', await cmd(0, ''))).runnerStatus).toBe('no_output');
    expect((await toTestRunResult('e', await cmd(null, '', { signal: 'SIGKILL' }))).runnerStatus).toBe(
      'crashed',
    );
    expect((await toTestRunResult('e', await cmd(1, 'segfault'))).runnerStatus).toBe('crashed');
  });
});

describe('Regression (F56)', () => {
  const tr = (
    failing: string[],
    status: TestResult['status'] = failing.length ? 'failed' : 'passed',
  ): TestResult => ({
    status,
    failingTests: failing,
    summary: { passed: 1, failed: failing.length, skipped: 0 },
    revision: 'r',
    command: { exitCode: failing.length ? 1 : 0 } as CommandResult,
  });
  it('new failures = candidate − baseline; fixed tracked', async () => {
    const dir = tmpDir();
    const rv = new RegressionVerifier((id) => path.join(dir, id, 'baseline.json'));
    await rv.recordBaseline('run', 'base', tr(['a::old']));
    const b = await rv.loadBaseline('run');
    expect(rv.compare(b, tr(['a::old']))).toMatchObject({ status: 'passed', newFailures: [] });
    expect(rv.compare(b, tr(['a::new']))).toMatchObject({
      status: 'failed',
      newFailures: ['a::new'],
      fixed: ['a::old'],
    });
    expect(rv.compare(null, tr([]))).toMatchObject({ status: 'unavailable', baselineAvailable: false });
  });
});

describe('SonarQube analysis + quality gate (F57, F58)', () => {
  it('maps gate statuses', () => {
    expect(mapQualityGate({ ok: true, value: { status: 'OK' } }).status).toBe('passed');
    expect(
      mapQualityGate({
        ok: true,
        value: {
          status: 'ERROR',
          conditions: [{ metricKey: 'new_bugs', status: 'ERROR', actualValue: '1', errorThreshold: '0' }],
        },
      }),
    ).toMatchObject({ status: 'failed', conditions: [{ metric: 'new_bugs' }] });
    expect(mapQualityGate({ ok: true, value: { status: 'NONE' } }).status).toBe('unavailable');
    expect(mapQualityGate({ ok: false }).status).toBe('unavailable');
  });
  it('parses report-task.txt', () => {
    expect(
      parseReportTask('projectKey=k\nceTaskId=AX1\nceTaskUrl=https://x/api/ce/task?id=AX1\n').ceTaskId,
    ).toBe('AX1');
  });
  const mk = (seq: string[], gate: 'OK' | 'ERROR' | null, now: () => number) => {
    let i = 0;
    const client: SonarClientPort = {
      getCeTask: async () => ({
        ok: true,
        value: {
          status: seq[Math.min(i++, seq.length - 1)] as
            'PENDING' | 'IN_PROGRESS' | 'SUCCESS' | 'FAILED' | 'CANCELED',
          analysisId: 'AN1',
        },
      }),
      getQualityGate: async () => (gate ? { ok: true, value: { status: gate } } : { ok: false }),
    };
    return new SonarAnalysis(
      fakeRunner(0),
      client,
      {
        organization: 'o',
        projectKey: 'k',
        hostUrl: 'h',
        qualityGateTimeoutSec: 30,
        pollIntervalMs: 0,
        sonarToken: 't',
      },
      now,
    );
  };
  it('polls CE until SUCCESS then fetches the gate', async () => {
    const r = await mk(['PENDING', 'IN_PROGRESS', 'SUCCESS'], 'OK', () => 0).pollAndGate({
      status: 'pending',
      projectKey: 'k',
      revision: 'r',
      ceTaskId: 'c',
    });
    expect(r.analysis).toMatchObject({ status: 'success', analysisId: 'AN1' });
    expect(r.qualityGate.status).toBe('passed');
  });
  it('FAILED → failed; HTTP error on gate → unavailable; timeout → unavailable', async () => {
    expect(
      (
        await mk(['FAILED'], 'OK', () => 0).pollAndGate({
          status: 'pending',
          projectKey: 'k',
          revision: 'r',
          ceTaskId: 'c',
        })
      ).analysis.status,
    ).toBe('failed');
    expect(
      (
        await mk(['SUCCESS'], null, () => 0).pollAndGate({
          status: 'pending',
          projectKey: 'k',
          revision: 'r',
          ceTaskId: 'c',
        })
      ).qualityGate.status,
    ).toBe('unavailable');
    let t = 0;
    expect(
      (
        await mk(['PENDING'], 'OK', () => (t += 10_000)).pollAndGate({
          status: 'pending',
          projectKey: 'k',
          revision: 'r',
          ceTaskId: 'c',
        })
      ).analysis.status,
    ).toBe('unavailable');
  });
  it('scanner gets SONAR_TOKEN via secretEnv only', async () => {
    const runner = fakeRunner(1);
    const client = {
      getCeTask: async () => ({ ok: false as const }),
      getQualityGate: async () => ({ ok: false as const }),
    };
    const r = await new SonarAnalysis(runner, client, {
      organization: 'o',
      projectKey: 'k',
      hostUrl: 'h',
      qualityGateTimeoutSec: 1,
      sonarToken: 'tok',
    }).analyse('.', 'nightguard/x', 'r', tmpDir());
    expect(r.analysis.status).toBe('failed');
    expect(runner.calls[0]!.secretEnv).toEqual({ SONAR_TOKEN: 'tok' });
    expect(runner.calls[0]!.argv.join(' ')).not.toContain('tok');
    // Never the newest version of the day: this program gets the token.
    expect(runner.calls[0]!.argv[2]).toMatch(/^@sonar\/scan@\d+\.\d+\.\d+$/);
  });
  it('falls back to pull_request analysis when the branch scan fails and a PR exists', async () => {
    const runner = fakeRunner(1);
    const client = {
      getCeTask: async () => ({ ok: false as const }),
      getQualityGate: async () => ({ ok: false as const }),
    };
    const cfg = {
      organization: 'o',
      projectKey: 'k',
      hostUrl: 'h',
      qualityGateTimeoutSec: 1,
      sonarToken: 't',
    };
    await new SonarAnalysis(runner, client, cfg).analyse('.', 'nightguard/x', 'r', tmpDir(), undefined, {
      key: '7',
      base: 'main',
    });
    expect(runner.calls).toHaveLength(2);
    expect(runner.calls[0]!.argv).toContain('-Dsonar.branch.name=nightguard/x');
    expect(runner.calls[1]!.argv).toEqual(
      expect.arrayContaining(['-Dsonar.pullrequest.key=7', '-Dsonar.pullrequest.base=main']),
    );
    const noPr = fakeRunner(1);
    await new SonarAnalysis(noPr, client, cfg).analyse('.', 'nightguard/x', 'r', tmpDir());
    expect(noPr.calls).toHaveLength(1);
  });
});

describe('Flaky tests (F24–F26)', () => {
  const f = new FlakyTestAnalyzer({ maxReruns: 5, minRuns: 5 });
  const runOf = (status: 'passed' | 'failed', ok = true): TestRunResult => ({
    executionId: '',
    runnerStatus: ok ? 'ok' : 'crashed',
    tests: [{ suite: 's', name: 't', status }],
  });
  it('reruns exactly N times with distinct executionIds; > hard max throws', async () => {
    let n = 0;
    const runs = await f.rerun(
      async () => {
        n++;
        return runOf('passed');
      },
      { executionId: 'x' },
      7,
    );
    expect(n).toBe(7);
    expect(new Set(runs.map((r) => r.executionId)).size).toBe(7);
    await expect(f.rerun(async () => runOf('passed'), { executionId: 'x' }, 21)).rejects.toThrow(
      /RETRY_LIMIT_EXCEEDED/,
    );
  });
  it('classifies deterministic, flaky (seeded), and insufficient evidence', () => {
    let seed = 42;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    const flaky = Array.from({ length: 10 }, () => runOf(rnd() < 0.5 ? 'passed' : 'failed'));
    expect(f.analyse(['s::t'], Array(5).fill(runOf('passed')))[0]!.verdict).toBe('stable_pass');
    expect(f.analyse(['s::t'], Array(5).fill(runOf('failed')))[0]!.verdict).toBe('stable_fail');
    expect(f.analyse(['s::t'], flaky)[0]!.verdict).toBe('flaky');
    expect(f.analyse(['s::t'], [runOf('passed'), runOf('failed')])[0]!.verdict).toBe('insufficient_evidence');
    expect(f.analyse(['s::t'], [...Array(4).fill(runOf('passed')), runOf('failed', false)])[0]!.verdict).toBe(
      'insufficient_evidence',
    );
  });
});
