import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  STATE_SCHEMA_VERSION,
  type AgentId,
  type AgentState,
  type AttemptRecord,
  type DataStatus,
  type EventBus,
  executionIdOf,
  type ExecutionEvent,
  type FlakyTestVerdict,
  type MorningReport,
  type Outcome,
  type PrSummary,
  type QualityGateResult,
  type RecoveryRecord,
  type Result,
  type RunId,
  type RunState,
  type Task,
  type TaskId,
  type TaskState,
  type VerificationResult,
} from '../contracts/index.js';
import { fail, makeError, ok } from '../core/errors.js';
import { reportError } from '../logging/Logger.js';
import { defaultRedactor, type Redactor } from '../logging/Redactor.js';
import { RunStateSchema } from '../persistence/schemas.js';
import { verificationArtifactPath } from '../verification/artifacts.js';
import { computeTaskSummary } from './TaskSummary.js';

/** Files other parts of a run leave in its directory for the report. */
export const REPORT_INPUTS = {
  prSummaries: 'pr-summaries.json',
  dependencies: 'dependencies.json',
  flakyTests: 'flaky-tests.json',
  narrative: 'narrative.json',
} as const;

export interface ReportBuilderOptions {
  runsDir: string;
  productVersion?: string;
  repositoryMeta?: {
    fullName?: string;
    rootPath?: string;
    defaultBranch?: string;
  };
  getQualityGate?: (branch: string) => Promise<Result<QualityGateResult>>;
  redactor?: Redactor;
  eventBus?: EventBus;
}

const ALL_AGENT_IDS: readonly AgentId[] = ['scout', 'planner', 'repair', 'verifier', 'reporter'];

function taskStateToOutcome(state: TaskState): Outcome {
  switch (state) {
    case 'accepted':
      return 'succeeded';
    case 'rejected':
      return 'rejected';
    case 'failed':
      return 'failed';
    case 'skipped':
    case 'cancelled':
      return 'skipped';
    case 'interrupted':
      return 'interrupted';
    case 'awaiting_human_review':
      return 'inconclusive';
    case 'queued':
    case 'assigned':
    case 'running':
    case 'verifying':
    case 'retry_pending':
      return 'pending';
  }
}

function defaultReasonForTask(task: Task): string {
  if (task.stateReason && task.stateReason.trim().length > 0) {
    return task.stateReason;
  }
  if (task.lastError?.message) {
    return `${task.lastError.code}: ${task.lastError.message}`;
  }
  switch (task.state) {
    case 'accepted':
      return task.pullRequest
        ? `Accepted and published as PR #${task.pullRequest.number}`
        : 'Accepted after verification';
    case 'rejected':
      return 'Rejected by verification acceptance policy';
    case 'failed':
      return 'Task failed during execution';
    case 'interrupted':
      return 'Task interrupted before completion';
    case 'awaiting_human_review':
      return 'Requires human review';
    case 'skipped':
      return 'Task skipped';
    case 'cancelled':
      return 'Task cancelled';
    default:
      return `Task in state "${task.state}" (stage: ${task.stage})`;
  }
}

function readJsonlFile<T>(filePath: string): { present: boolean; records: T[]; parseErrors: number } {
  if (!existsSync(filePath)) {
    return { present: false, records: [], parseErrors: 0 };
  }
  const raw = readFileSync(filePath, 'utf8');
  const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const records: T[] = [];
  let parseErrors = 0;

  for (const line of lines) {
    try {
      records.push(JSON.parse(line) as T);
    } catch {
      parseErrors += 1;
    }
  }
  return { present: true, records, parseErrors };
}

/** The latest result of each task, from where VerificationPipeline stores it (matrix §6.2). */
function loadVerificationResults(runDir: string, tasks: Task[]): Map<TaskId, VerificationResult> {
  const byTask = new Map<TaskId, VerificationResult>();
  for (const { taskId, attempt } of tasks) {
    for (let n = attempt; n >= 1 && !byTask.has(taskId); n--) {
      const file = join(runDir, verificationArtifactPath(executionIdOf(taskId, n, 'verify')));
      const result = readJson<Partial<VerificationResult>>(file);
      if (result?.taskId === taskId && result.evidence && result.decision)
        byTask.set(taskId, result as VerificationResult);
    }
  }
  return byTask;
}

/** A JSON file of the run directory; undefined when it is absent. An unreadable one is reported. */
function readJson<T>(file: string): T | undefined {
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch (e) {
    reportError(e, undefined, {
      component: 'reporting/ReportBuilder',
      operation: 'readJson',
      details: { file },
    });
    return undefined;
  }
}

function loadRecoveryRecords(runDir: string, state: RunState, events: ExecutionEvent[]): RecoveryRecord[] {
  const records: RecoveryRecord[] = [];
  // RecoveryService stores one record per recovery; `last-applied.json` is a copy of the latest.
  const dir = join(runDir, 'recovery');
  const files = existsSync(dir)
    ? readdirSync(dir).filter((f) => f.endsWith('.json') && f !== 'last-applied.json')
    : [];
  for (const file of files.sort()) {
    const record = readJson<RecoveryRecord>(join(dir, file));
    if (record?.runId && record.outcome) records.push(record);
  }

  // Also check recovery.completed / recovery.failed events if no standalone files were written
  if (records.length === 0) {
    for (const ev of events) {
      if (ev.type === 'recovery.completed' || ev.type === 'recovery.failed') {
        const data = ev.data ?? {};
        const fromSeq = typeof data['fromSeq'] === 'number' ? data['fromSeq'] : 0;
        const completed = Array.isArray(data['completed']) ? (data['completed'] as TaskId[]) : [];
        records.push({
          runId: state.session.runId,
          recoveredAt: ev.ts,
          fromCheckpointSeq: fromSeq,
          completed,
          toResume: [],
          needsHuman: [],
          outcome: ev.type === 'recovery.failed' ? 'failed' : 'recovered',
        });
      }
    }
  }

  // Fallback to state.session.resumedFrom if neither files nor events had records
  if (records.length === 0 && state.session.resumedFrom && state.session.resumedFrom.length > 0) {
    for (const entry of state.session.resumedFrom) {
      const seqPart = entry.checkpointId.split('#')[1];
      const seq = seqPart ? Number.parseInt(seqPart, 10) : 0;
      records.push({
        runId: state.session.runId,
        recoveredAt: entry.at,
        fromCheckpointSeq: Number.isNaN(seq) ? 0 : seq,
        completed: [],
        toResume: [],
        needsHuman: [],
        outcome: 'recovered',
      });
    }
  }

  return records;
}

export class ReportBuilder {
  private readonly runsDir: string;
  private readonly productVersion: string;
  private readonly repositoryMeta?: ReportBuilderOptions['repositoryMeta'];
  private readonly getQualityGate?: ReportBuilderOptions['getQualityGate'];
  private readonly redactor: Redactor;

  constructor(options: ReportBuilderOptions) {
    this.runsDir = options.runsDir;
    this.productVersion = options.productVersion ?? '0.1.0';
    this.repositoryMeta = options.repositoryMeta;
    this.getQualityGate = options.getQualityGate;
    this.redactor = options.redactor ?? defaultRedactor;
  }

  async build(runId: RunId): Promise<Result<MorningReport>> {
    const runDir = join(this.runsDir, runId);
    const statePath = join(runDir, 'state.json');

    if (!existsSync(runDir) || !existsSync(statePath)) {
      return fail(
        makeError(
          'RUN_NOT_FOUND',
          `Run "${runId}" not found (missing ${statePath}).`,
          'reporting/ReportBuilder',
          'build',
          { runId, details: { runDir, statePath } },
        ),
      );
    }

    let rawState: unknown;
    try {
      rawState = JSON.parse(readFileSync(statePath, 'utf8'));
    } catch (e) {
      return fail(
        makeError(
          'STATE_CORRUPT',
          `Run state file is corrupt JSON (${statePath}): ${e instanceof Error ? e.message : String(e)}`,
          'reporting/ReportBuilder',
          'build',
          { runId, details: { statePath } },
        ),
      );
    }

    if (
      typeof rawState === 'object' &&
      rawState !== null &&
      'schemaVersion' in rawState &&
      (rawState as { schemaVersion: unknown }).schemaVersion !== STATE_SCHEMA_VERSION
    ) {
      return fail(
        makeError(
          'STATE_INCOMPATIBLE',
          `Run state schemaVersion ${(rawState as { schemaVersion: unknown }).schemaVersion} is incompatible with supported version ${STATE_SCHEMA_VERSION} (${statePath}).`,
          'reporting/ReportBuilder',
          'build',
          { runId, details: { statePath } },
        ),
      );
    }

    const parsedState = RunStateSchema.safeParse(rawState);
    if (!parsedState.success) {
      return fail(
        makeError(
          'STATE_CORRUPT',
          `Run state failed validation (${statePath}): ${parsedState.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
          'reporting/ReportBuilder',
          'build',
          { runId, details: { statePath } },
        ),
      );
    }

    const state = parsedState.data as unknown as RunState;
    const historyFile = readJsonlFile<AttemptRecord>(join(runDir, 'history.jsonl'));
    const eventsFile = readJsonlFile<ExecutionEvent>(join(runDir, 'events.jsonl'));
    const verificationByTask = loadVerificationResults(runDir, Object.values(state.tasks));
    const recoveries = loadRecoveryRecords(runDir, state, eventsFile.records);
    const prSummaries = readJson<PrSummary[]>(join(runDir, REPORT_INPUTS.prSummaries));
    const dependencies = readJson<{ sections: Record<string, DataStatus> }>(
      join(runDir, REPORT_INPUTS.dependencies),
    );
    const flakyTests = readJson<FlakyTestVerdict[]>(join(runDir, REPORT_INPUTS.flakyTests));
    const narrative = readJson<MorningReport['narrative']>(join(runDir, REPORT_INPUTS.narrative));
    // The engine writes a record per stage; an attempt is one repair.
    const repairs = historyFile.records.filter((h) => h.stage === 'repair');

    const taskSummary = computeTaskSummary(state);
    const taskList = Object.values(state.tasks);

    // Group history records by taskId
    const historyByTask = new Map<TaskId, AttemptRecord[]>();
    for (const rec of historyFile.records) {
      const arr = historyByTask.get(rec.taskId) ?? [];
      arr.push(rec);
      historyByTask.set(rec.taskId, arr);
    }

    // Build tasks array
    const reportTasks: MorningReport['tasks'] = taskList.map((task) => {
      const taskAttempts = historyByTask.get(task.taskId) ?? [];
      const changedFilesSet = new Set<string>();
      for (const rec of taskAttempts) {
        for (const f of rec.changedFiles ?? []) {
          changedFilesSet.add(f);
        }
      }

      const ver = verificationByTask.get(task.taskId);
      const outcome = taskStateToOutcome(task.state);
      const reason = defaultReasonForTask(task);

      return {
        taskId: task.taskId,
        issueId: task.issueId,
        title: this.redactor.redact(task.title),
        state: task.state,
        attempts: taskAttempts.filter((h) => h.stage === 'repair').length || task.attempt,
        outcome,
        reason: this.redactor.redact(reason),
        changedFiles: Array.from(changedFilesSet).sort(),
        ...(ver
          ? {
              verification: {
                build: ver.evidence.build.status,
                tests: ver.evidence.tests.status,
                regression: ver.evidence.regression.status,
                analysis: ver.evidence.analysis.status,
                qualityGate: ver.evidence.qualityGate.status,
                issueResolved: ver.evidence.issueResolution.resolved,
              },
            }
          : {}),
        ...(task.pullRequest ? { pullRequest: task.pullRequest } : {}),
      };
    });

    // Build outcomes list (F87: EVERY task in state.json appears once + every *.failed event)
    const outcomes: MorningReport['outcomes'] = [];
    for (const t of reportTasks) {
      outcomes.push({
        ref: t.taskId,
        kind: 'task',
        outcome: t.outcome,
        reason: t.reason ?? `Task state: ${t.state}`,
      });
    }

    for (const ev of eventsFile.records) {
      if (ev.type.endsWith('.failed') || ev.status === 'failed') {
        const reason =
          ev.error?.message ??
          (typeof ev.data?.['reason'] === 'string' ? ev.data['reason'] : `Operation ${ev.type} failed`);
        outcomes.push({
          ref: `${ev.type}:${ev.eventId}`,
          kind: 'operation',
          outcome: 'failed',
          reason: this.redactor.redact(reason),
        });
      }
    }

    for (const w of state.workflows) {
      if (w.state !== 'failed' || w.kind === 'tech_debt') continue; // the engine's failures are events
      outcomes.push({
        ref: w.workflowId,
        kind: 'operation',
        outcome: 'failed',
        reason: this.redactor.redact(w.error?.message ?? `workflow ${w.kind} failed`),
      });
    }

    // Build human actions
    const humanActions: MorningReport['humanActions'] = [];
    for (const task of taskList) {
      if (task.state === 'awaiting_human_review') {
        humanActions.push({
          taskId: task.taskId,
          action: `Review task ${task.taskId} (${this.redactor.redact(task.title)})`,
          reason: this.redactor.redact(defaultReasonForTask(task)),
        });
      } else if (task.state === 'failed') {
        humanActions.push({
          taskId: task.taskId,
          action: `Investigate failed task ${task.taskId}`,
          reason: this.redactor.redact(defaultReasonForTask(task)),
        });
      } else if (task.state === 'interrupted') {
        humanActions.push({
          taskId: task.taskId,
          action: `Resume interrupted run via "nightguard resume --run-id ${runId}"`,
          reason: this.redactor.redact(defaultReasonForTask(task)),
        });
      }
    }

    // Build agent stats from state.agents + events.jsonl
    const agentTaskSets = new Map<AgentId, Set<string>>();
    const agentFailures = new Map<AgentId, number>();
    for (const id of ALL_AGENT_IDS) {
      agentTaskSets.set(id, new Set<string>());
      agentFailures.set(id, 0);
    }

    for (const ev of eventsFile.records) {
      if (!ev.agentId) continue;
      if (
        ev.taskId &&
        (ev.type === 'task.assigned' || ev.type === 'agent.status_changed' || ev.type === 'task.handoff')
      ) {
        agentTaskSets.get(ev.agentId)?.add(ev.taskId);
      }
      if (ev.type === 'agent.failed') {
        agentFailures.set(ev.agentId, (agentFailures.get(ev.agentId) ?? 0) + 1);
      }
    }

    const agents: MorningReport['agents'] = ALL_AGENT_IDS.map((agentId) => {
      const rec = state.agents[agentId];
      const lastStatus: AgentState = rec?.status ?? 'idle';
      return {
        agentId,
        tasksHandled: agentTaskSets.get(agentId)?.size ?? 0,
        failures: agentFailures.get(agentId) ?? 0,
        lastStatus,
      };
    });

    // Optional live quality gate call for main branch
    const defaultBranch = this.repositoryMeta?.defaultBranch ?? 'main';
    let mainBranchGate: QualityGateResult | { status: 'unavailable' } = { status: 'unavailable' };
    let qualityGateSectionStatus: DataStatus = 'unavailable';

    if (this.getQualityGate) {
      const gateRes = await this.getQualityGate(defaultBranch);
      if (gateRes.ok) {
        mainBranchGate = gateRes.value;
        qualityGateSectionStatus = gateRes.value.status === 'unavailable' ? 'unavailable' : 'available';
      }
    }

    // Summary counts
    const uniquePrNumbers = new Set<number>();
    for (const t of taskList) {
      if (t.pullRequest) {
        uniquePrNumbers.add(t.pullRequest.number);
      }
    }

    const pendingCount =
      taskSummary.byState.queued +
      taskSummary.byState.assigned +
      taskSummary.byState.running +
      taskSummary.byState.verifying +
      taskSummary.byState.retry_pending;

    let sonarDiscovered = Object.keys(state.issues).length;
    for (const ev of eventsFile.records) {
      if (ev.type === 'sonar.issues_retrieved' && typeof ev.data?.['total'] === 'number') {
        sonarDiscovered = Math.max(sonarDiscovered, ev.data['total']);
      }
    }

    const durationMs =
      state.session.endedAt !== undefined
        ? Math.max(0, Date.parse(state.session.endedAt) - Date.parse(state.session.startedAt))
        : undefined;

    const sections: Record<string, DataStatus> = {
      summary: 'available',
      repository: 'available',
      issues: sonarDiscovered > 0 || Object.keys(state.issues).length > 0 ? 'available' : 'unavailable',
      repairs: historyFile.present ? 'available' : 'unavailable',
      pullRequests: 'available',
      verification: verificationByTask.size > 0 ? 'available' : 'unavailable',
      agents: eventsFile.present || Object.keys(state.agents).length > 0 ? 'available' : 'unavailable',
      recoveries: 'available',
      outcomes: 'available',
      qualityGate: qualityGateSectionStatus,
      pr_monitoring: prSummaries ? 'available' : 'not_configured',
      pr_repairs: 'not_attempted', // F20-F22 deferred (P2)
      ...(dependencies?.sections ?? { dependencies: 'not_configured' }),
      flaky_tests: flakyTests ? 'available' : 'not_configured',
      flaky_test_repairs: 'not_attempted', // F27-F30 deferred (P2)
    };

    const report: MorningReport = {
      reportVersion: 1,
      generatedAt: new Date().toISOString(),
      runId: state.session.runId,
      product: {
        name: 'NightGuard AI',
        version: this.productVersion,
      },
      session: {
        state: state.session.state,
        startedAt: state.session.startedAt,
        ...(state.session.endedAt ? { endedAt: state.session.endedAt } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        recoveries: recoveries.length,
      },
      repository: {
        ...(this.repositoryMeta?.fullName ? { fullName: this.repositoryMeta.fullName } : {}),
        rootPath: this.repositoryMeta?.rootPath ?? state.session.repositoryId,
        defaultBranch,
        baseSha: state.session.baseSha,
      },
      summary: {
        issuesDiscovered: sonarDiscovered,
        issuesPrioritised: Math.max(Object.keys(state.plans).length, taskList.length),
        repairAttempts: historyFile.present
          ? repairs.length
          : taskList.reduce((acc, t) => acc + t.attempt, 0),
        accepted: taskSummary.byState.accepted,
        rejected: taskSummary.byState.rejected,
        failed: taskSummary.byState.failed,
        pending: pendingCount,
        interrupted: taskSummary.byState.interrupted,
        awaitingHuman: taskSummary.byState.awaiting_human_review,
        pullRequests: uniquePrNumbers.size,
      },
      taskSummary,
      tasks: reportTasks,
      qualityGate: {
        mainBranch: mainBranchGate,
      },
      agents,
      recoveries,
      outcomes,
      humanActions,
      ...(prSummaries ? { prSummaries } : {}),
      ...(dependencies ? { dependencies } : {}),
      ...(flakyTests ? { flakyTests } : {}),
      ...(narrative ? { narrative } : {}),
      sections,
    };

    return ok(this.redactor.redactObject(report));
  }
}
