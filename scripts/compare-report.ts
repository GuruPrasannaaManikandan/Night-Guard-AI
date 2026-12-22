import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  TASK_STATES,
  type AttemptRecord,
  type ExecutionEvent,
  type MorningReport,
  type RunState,
  type TaskState,
} from '../src/contracts/index.js';
import { reportError } from '../src/logging/Logger.js';

export interface ReportMismatch {
  field: string;
  expected: unknown;
  actual: unknown;
}

export interface CompareReportResult {
  valid: boolean;
  mismatches: ReportMismatch[];
}

function readJsonl<T>(filePath: string): T[] {
  if (!existsSync(filePath)) return [];
  const raw = readFileSync(filePath, 'utf8');
  const out: T[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch (e) {
      reportError(e, undefined, {
        component: 'scripts/compare-report',
        operation: 'readJsonl',
        details: { filePath },
      });
    }
  }
  return out;
}

export function compareReportWithRunDir(runDir: string): CompareReportResult {
  const mismatches: ReportMismatch[] = [];
  const statePath = join(runDir, 'state.json');
  const reportPath = join(runDir, 'report.json');
  const historyPath = join(runDir, 'history.jsonl');
  const eventsPath = join(runDir, 'events.jsonl');

  if (!existsSync(statePath)) {
    return {
      valid: false,
      mismatches: [{ field: 'state.json', expected: 'exists', actual: 'missing' }],
    };
  }
  if (!existsSync(reportPath)) {
    return {
      valid: false,
      mismatches: [{ field: 'report.json', expected: 'exists', actual: 'missing' }],
    };
  }

  const state = JSON.parse(readFileSync(statePath, 'utf8')) as RunState;
  const report = JSON.parse(readFileSync(reportPath, 'utf8')) as MorningReport;
  // one record per stage; an attempt is one repair
  const history = readJsonl<AttemptRecord>(historyPath).filter((h) => h.stage === 'repair');
  const events = readJsonl<ExecutionEvent>(eventsPath);

  const check = (field: string, expected: unknown, actual: unknown): void => {
    if (expected !== actual) {
      mismatches.push({ field, expected, actual });
    }
  };

  check('runId', state.session.runId, report.runId);
  check('session.state', state.session.state, report.session.state);

  const tasks = Object.values(state.tasks);
  check('taskSummary.total', tasks.length, report.taskSummary.total);
  check('tasks.length', tasks.length, report.tasks.length);

  const expectedByState = Object.fromEntries(TASK_STATES.map((s) => [s, 0])) as Record<TaskState, number>;
  for (const t of tasks) {
    expectedByState[t.state] = (expectedByState[t.state] ?? 0) + 1;
  }

  let reportByStateSum = 0;
  for (const st of TASK_STATES) {
    check(`taskSummary.byState.${st}`, expectedByState[st], report.taskSummary.byState[st]);
    reportByStateSum += report.taskSummary.byState[st] ?? 0;
  }
  check('taskSummary.byState.sum', tasks.length, reportByStateSum);

  const expectedPending =
    expectedByState.queued +
    expectedByState.assigned +
    expectedByState.running +
    expectedByState.verifying +
    expectedByState.retry_pending;

  check('summary.accepted', expectedByState.accepted, report.summary.accepted);
  check('summary.rejected', expectedByState.rejected, report.summary.rejected);
  check('summary.failed', expectedByState.failed, report.summary.failed);
  check('summary.pending', expectedPending, report.summary.pending);
  check('summary.interrupted', expectedByState.interrupted, report.summary.interrupted);
  check('summary.awaitingHuman', expectedByState.awaiting_human_review, report.summary.awaitingHuman);

  const expectedAttempts = existsSync(historyPath)
    ? history.length
    : tasks.reduce((sum, t) => sum + t.attempt, 0);
  check('summary.repairAttempts', expectedAttempts, report.summary.repairAttempts);

  const uniquePrs = new Set<number>();
  for (const t of tasks) {
    if (t.pullRequest) uniquePrs.add(t.pullRequest.number);
  }
  check('summary.pullRequests', uniquePrs.size, report.summary.pullRequests);

  // Verify F87: every task in state.json appears once in outcomes
  const taskOutcomeRefs = report.outcomes.filter((o) => o.kind === 'task').map((o) => o.ref);
  check('outcomes.taskCount', tasks.length, taskOutcomeRefs.length);
  for (const t of tasks) {
    const count = taskOutcomeRefs.filter((ref) => ref === t.taskId).length;
    check(`outcomes.task.${t.taskId}`, 1, count);
  }

  const failedOpEvents = events.filter((ev) => ev.type.endsWith('.failed') || ev.status === 'failed');
  const failedWorkflows = state.workflows.filter((w) => w.state === 'failed' && w.kind !== 'tech_debt');
  const reportOpOutcomes = report.outcomes.filter((o) => o.kind === 'operation');
  check(
    'outcomes.failedOperationsCount',
    failedOpEvents.length + failedWorkflows.length,
    reportOpOutcomes.length,
  );

  return {
    valid: mismatches.length === 0,
    mismatches,
  };
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  const runDir = process.argv[2];
  if (!runDir) {
    console.error('Usage: tsx scripts/compare-report.ts <runDir>');
    process.exit(2);
  }
  const result = compareReportWithRunDir(resolve(runDir));
  if (result.valid) {
    console.log(`PASS: Zero mismatches between report.json and raw files in ${runDir}`);
    process.exit(0);
  } else {
    console.error(`FAIL: ${result.mismatches.length} mismatch(es) found:`);
    for (const m of result.mismatches) {
      console.error(
        `  ${m.field}: expected=${JSON.stringify(m.expected)} actual=${JSON.stringify(m.actual)}`,
      );
    }
    process.exit(1);
  }
}
