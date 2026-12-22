import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { compareReportWithRunDir } from '../../scripts/compare-report.js';
import { STATE_SCHEMA_VERSION, TASK_STATES } from '../../src/contracts/index.js';
import type {
  AttemptRecord,
  ExecutionEvent,
  MorningReport,
  RunState,
  Task,
  VerificationResult,
} from '../../src/contracts/index.js';
import { ReportBuilder } from '../../src/reporting/ReportBuilder.js';
import { ReportRenderer } from '../../src/reporting/ReportRenderer.js';
import { renderHtml } from '../../src/reporting/renderHtml.js';
import { validateMorningReportJson } from '../../src/reporting/renderJson.js';
import { renderMarkdown } from '../../src/reporting/renderMarkdown.js';
import { computeTaskSummary } from '../../src/reporting/TaskSummary.js';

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

function makeTask(hexSuffix: string, state: Task['state'], extra: Partial<Task> = {}): Task {
  const id = `t-${hexSuffix.padStart(16, '0')}`;
  return {
    taskId: id,
    runId: 'ng-20261222-013005-a1b2c3',
    kind: 'sonar_issue',
    issueId: `sonar:${id}`,
    title: `Fix issue ${id}`,
    priority: 'medium',
    score: 50,
    state,
    stage: 'verify',
    attempt: 1,
    maxAttempts: 2,
    dependsOn: [],
    createdAt: '2026-12-22T01:30:05.000Z',
    updatedAt: '2026-12-22T01:40:00.000Z',
    ...extra,
  };
}

function createFixtureRunDir(): { runsDir: string; runId: string; runDir: string } {
  const runsDir = createTempDir('ng-rep-runs-');
  const runId = 'ng-20261222-013005-a1b2c3';
  const runDir = join(runsDir, runId);
  mkdirSync(join(runDir, 'stage-outputs'), { recursive: true });

  const t1 = makeTask('1', 'accepted', {
    title: 'Clean unused variable',
    pullRequest: {
      number: 11,
      url: 'https://github.com/acme/demo/pull/11',
      head: `nightguard/${runId}/sonar-0001`,
      base: 'main',
      draft: true,
      createdAt: '2026-12-22T01:45:00.000Z',
      reused: false,
    },
  });
  const t2 = makeTask('2', 'rejected', {
    title: 'Unsafe <script>alert("xss")</script> message',
    stateReason: 'quality_gate_failed',
  });
  const t3 = makeTask('3', 'failed', {
    title: 'Fix complex loop',
    stateReason: 'retries_exhausted',
  });
  const t4 = makeTask('4', 'awaiting_human_review', {
    title: 'Security hotspot',
    stateReason: 'high_risk_issue',
  });

  const state: RunState = {
    schemaVersion: STATE_SCHEMA_VERSION,
    session: {
      runId,
      repositoryId: 'abcdef123456',
      state: 'completed',
      startedAt: '2026-12-22T01:30:05.000Z',
      endedAt: '2026-12-22T02:00:05.000Z',
      baseSha: 'deadbeef12345678',
      options: {
        unattended: true,
        detach: false,
        maxDurationMinutes: 480,
        maxTasks: 20,
        dryRun: false,
        workflows: ['tech_debt'],
      },
      configHash: '0123456789abcdef',
      host: { hostname: 'nightguard-host', pid: 1234, platform: 'linux', node: '24.15.0' },
    },
    workflows: [
      {
        workflowId: `${runId}:tech_debt`,
        runId,
        kind: 'tech_debt',
        state: 'completed',
        taskIds: [t1.taskId, t2.taskId, t3.taskId, t4.taskId],
      },
    ],
    tasks: {
      [t1.taskId]: t1,
      [t2.taskId]: t2,
      [t3.taskId]: t3,
      [t4.taskId]: t4,
    },
    agents: {
      scout: { agentId: 'scout', status: 'idle', updatedAt: '2026-12-22T01:31:00.000Z' },
      planner: { agentId: 'planner', status: 'idle', updatedAt: '2026-12-22T01:32:00.000Z' },
      repair: { agentId: 'repair', status: 'idle', updatedAt: '2026-12-22T01:50:00.000Z' },
      verifier: { agentId: 'verifier', status: 'idle', updatedAt: '2026-12-22T01:55:00.000Z' },
      reporter: { agentId: 'reporter', status: 'completed', updatedAt: '2026-12-22T02:00:00.000Z' },
    },
    plans: { [`p-${t1.taskId}`]: {} as never, [`p-${t2.taskId}`]: {} as never },
    issues: {
      [`sonar:${t1.taskId}`]: {} as never,
      [`sonar:${t2.taskId}`]: {} as never,
      [`sonar:${t3.taskId}`]: {} as never,
    },
    discoveries: {},
    lastCheckpointSeq: 3,
    updatedAt: '2026-12-22T02:00:05.000Z',
  };

  writeFileSync(join(runDir, 'state.json'), JSON.stringify(state, null, 2), 'utf8');

  const history: AttemptRecord[] = [
    {
      runId,
      taskId: t1.taskId,
      issueId: t1.issueId,
      attempt: 1,
      stage: 'repair',
      executionId: `x-${t1.taskId}-1-repair`,
      status: 'succeeded',
      startedAt: '2026-12-22T01:35:00.000Z',
      endedAt: '2026-12-22T01:38:00.000Z',
      changedFiles: ['src/app.ts'],
    },
    {
      runId,
      taskId: t2.taskId,
      issueId: t2.issueId,
      attempt: 1,
      stage: 'repair',
      executionId: `x-${t2.taskId}-1-repair`,
      status: 'rejected',
      startedAt: '2026-12-22T01:40:00.000Z',
      endedAt: '2026-12-22T01:42:00.000Z',
      changedFiles: ['src/bad.ts'],
    },
  ];
  writeFileSync(
    join(runDir, 'history.jsonl'),
    `${history.map((h) => JSON.stringify(h)).join('\n')}\n`,
    'utf8',
  );

  const events: ExecutionEvent[] = [
    {
      eventId: '01J00000000000000000000001',
      seq: 1,
      ts: '2026-12-22T01:35:00.000Z',
      runId,
      type: 'task.assigned',
      taskId: t1.taskId,
      agentId: 'repair',
      status: 'started',
      data: { stage: 'repair' },
    },
    {
      eventId: '01J00000000000000000000002',
      seq: 2,
      ts: '2026-12-22T01:46:00.000Z',
      runId,
      type: 'agent.failed',
      taskId: t3.taskId,
      agentId: 'repair',
      status: 'failed',
      data: { reason: 'Tirion timed out' },
    },
  ];
  writeFileSync(join(runDir, 'events.jsonl'), `${events.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');

  const ver: VerificationResult = {
    taskId: t1.taskId,
    executionId: `x-${t1.taskId}-1-verify`,
    revision: 'deadbeef+diff',
    decision: 'accepted',
    reasons: [],
    decidedAt: '2026-12-22T01:44:00.000Z',
    evidence: {
      taskId: t1.taskId,
      revision: 'deadbeef+diff',
      requirements: {
        build: 'required',
        unitTests: 'required',
        regression: 'required',
        staticAnalysis: 'required',
        qualityGate: 'required',
        issueResolved: 'required',
      },
      isolation: {
        verified: true,
        defaultBranchShaBefore: 'deadbeef12345678',
        defaultBranchShaAfter: 'deadbeef12345678',
        outOfScopeFiles: [],
      },
      build: { status: 'passed', revision: 'deadbeef+diff' },
      tests: { status: 'passed', revision: 'deadbeef+diff' },
      regression: {
        status: 'passed',
        baselineAvailable: true,
        newFailures: [],
        fixed: [],
        revision: 'deadbeef+diff',
      },
      analysis: { status: 'success', projectKey: 'demo', revision: 'deadbeef+diff' },
      qualityGate: {
        status: 'passed',
        sonarStatus: 'OK',
        conditions: [],
        retrievedAt: '2026-12-22T01:44:00.000Z',
      },
      issueResolution: {
        issueId: t1.issueId,
        taskId: t1.taskId,
        revision: 'deadbeef+diff',
        resolved: 'yes',
        evidence: 'absent',
      },
    },
  };
  writeFileSync(
    join(runDir, 'stage-outputs', `x-${t1.taskId}-1-verify.json`),
    JSON.stringify(ver, null, 2),
    'utf8',
  );

  return { runsDir, runId, runDir };
}

describe('F83-F87 & X-12 — TaskSummary, ReportBuilder, Renderers, and compare-report', () => {
  it('F83: TaskSummary counts are disjoint and sum to total tasks', () => {
    const tasks: Record<string, Task> = {};
    for (const [idx, state] of TASK_STATES.entries()) {
      const t = makeTask(idx.toString(16), state);
      tasks[t.taskId] = t;
    }
    const summary = computeTaskSummary({ tasks });
    expect(summary.total).toBe(TASK_STATES.length);
    const sum = Object.values(summary.byState).reduce((a, b) => a + b, 0);
    expect(sum).toBe(summary.total);
    for (const state of TASK_STATES) {
      expect(summary.byState[state]).toBe(1);
    }
  });

  it('F84-F87, C13 & X-12: renderAll attaches narrative, escapes HTML XSS, validates JSON Schema, and passes compare-report', async () => {
    const { runsDir, runId, runDir } = createFixtureRunDir();
    const builder = new ReportBuilder({ runsDir });
    const buildRes = await builder.build(runId);

    expect(buildRes.ok).toBe(true);
    if (!buildRes.ok) return;
    const report = buildRes.value;

    const taskOutcomes = report.outcomes.filter((o) => o.kind === 'task');
    expect(taskOutcomes).toHaveLength(4);
    expect(report.outcomes.some((o) => o.kind === 'operation' && o.outcome === 'failed')).toBe(true);
    expect(report.qualityGate.mainBranch.status).toBe('unavailable');
    expect(report.sections['qualityGate']).toBe('unavailable');
    expect(report.sections['pr_repairs']).toBe('not_attempted');

    // Shared orchestration port renderAll(report, narrative?) attaches narrative across md/json/html
    const renderer = new ReportRenderer({ runsDir, model: 'openai:gpt-4o-mini' });
    const narrativeText = 'Overnight shift accepted 1 repair and flagged 1 security hotspot for review.';
    const renderAllRes = await renderer.renderAll(report, narrativeText);
    expect(renderAllRes.ok).toBe(true);
    if (!renderAllRes.ok) return;
    expect(renderAllRes.value).toHaveLength(3);

    const html = readFileSync(join(runDir, 'report.html'), 'utf8');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
    expect(html).toContain('Unavailable');
    expect(html).toContain(narrativeText);

    const md = readFileSync(join(runDir, 'report.md'), 'utf8');
    expect(md).toContain(narrativeText);
    for (const heading of [
      '## Summary',
      '## Repository',
      '## Issues',
      '## Repairs',
      '## Pull Requests',
      '## Verification',
      '## Agents',
      '## Recoveries',
      '## Failures & Human Actions',
      '## Pending',
      '## Data Availability',
    ]) {
      expect(md).toContain(heading);
    }

    const parsedJson = JSON.parse(readFileSync(join(runDir, 'report.json'), 'utf8')) as MorningReport;
    expect(parsedJson.narrative?.text).toBe(narrativeText);
    expect(parsedJson.narrative?.generatedBy).toBe('reporter-agent');
    expect(validateMorningReportJson(parsedJson).ok).toBe(true);

    // Invalid report aborts JSON write with REPORT_SCHEMA_INVALID
    const badReport = { ...report, reportVersion: 999 } as unknown as MorningReport;
    const badRender = await renderer.render(badReport, {
      format: 'json',
      outDir: createTempDir('ng-bad-json-'),
    });
    expect(badRender.ok).toBe(false);
    if (!badRender.ok) {
      expect(badRender.error.code).toBe('REPORT_SCHEMA_INVALID');
    }

    // X-12: compare-report reports zero mismatches
    const cmp = compareReportWithRunDir(runDir);
    expect(cmp.valid).toBe(true);
    expect(cmp.mismatches).toEqual([]);
  });

  it('F85: renderHtml escapes raw script tags directly and renders markdown headings', () => {
    const sampleReport: MorningReport = {
      reportVersion: 1,
      generatedAt: '2026-12-22T02:00:00.000Z',
      runId: 'ng-20261222-013005-a1b2c3',
      product: { name: 'NightGuard AI', version: '0.1.0' },
      session: { state: 'completed', startedAt: '2026-12-22T01:30:05.000Z', recoveries: 0 },
      repository: { rootPath: '/repo', defaultBranch: 'main', baseSha: 'abc' },
      summary: {
        issuesDiscovered: 1,
        issuesPrioritised: 1,
        repairAttempts: 0,
        accepted: 0,
        rejected: 0,
        failed: 1,
        pending: 0,
        interrupted: 0,
        awaitingHuman: 0,
        pullRequests: 0,
      },
      taskSummary: {
        total: 1,
        byState: {
          queued: 0,
          assigned: 0,
          running: 0,
          verifying: 0,
          accepted: 0,
          rejected: 0,
          failed: 1,
          interrupted: 0,
          retry_pending: 0,
          awaiting_human_review: 0,
          skipped: 0,
          cancelled: 0,
        },
      },
      tasks: [
        {
          taskId: 't-0000000000000001',
          issueId: 'sonar:1',
          title: '<script>evil()</script>',
          state: 'failed',
          attempts: 1,
          outcome: 'failed',
          reason: '<img src=x onerror=alert(1)>',
          changedFiles: [],
        },
      ],
      qualityGate: { mainBranch: { status: 'unavailable' } },
      agents: [],
      recoveries: [],
      outcomes: [
        {
          ref: 't-0000000000000001',
          kind: 'task',
          outcome: 'failed',
          reason: '<script>x</script>',
        },
      ],
      humanActions: [],
      sections: { summary: 'available' },
    };

    const html = renderHtml(sampleReport);
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;script&gt;evil()&lt;/script&gt;');
    expect(renderMarkdown(sampleReport)).toContain('## Summary');
  });
});
