/** F12: one RepairPlan and one Task per executable issue. `taskId` is deterministic (matrix §6.1). */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Result } from '../contracts/common.js';
import type { EventBus } from '../contracts/events.js';
import type { ErrorCode } from '../contracts/errors.js';
import { taskIdOf } from '../contracts/ids.js';
import type { PlanInput, RepairPlan } from '../contracts/maintenance.js';
import type { Task, TaskPriority } from '../contracts/tasks.js';
import { fail, makeError, ok } from '../core/errors.js';
import { isSafeRelativePath } from '../core/protectedPaths.js';
import { effectiveSeverity } from './classify/Classifier.js';
import { RepairPlanSchema } from './schemas.js';
import type { RepairPlanner } from './types.js';

const C = 'maintenance/RepairPlanner';
const SNIPPET_LINES = 3;
const PRIORITY: Record<string, TaskPriority> = {
  BLOCKER: 'critical',
  CRITICAL: 'high',
  MAJOR: 'medium',
};

export interface PlannerOptions {
  /** Plans are persisted in state.json, so the snippet in them is redacted. */
  redactor: { redact(text: string): string };
  commands?: { build?: string; test?: string };
  regression?: boolean;
  bus?: Pick<EventBus, 'emit'>;
}

export class SonarRepairPlanner implements RepairPlanner {
  constructor(private readonly o: PlannerOptions) {}

  plan(input: PlanInput): Result<{ plan: RepairPlan; task: Task }> {
    const { issue, risk, prioritised, scan } = input;
    const err = (code: ErrorCode, msg: string) =>
      fail(makeError(code, msg, C, 'plan', { runId: input.runId, details: { issueId: issue.issueId } }));
    if (!risk.repairable || prioritised.queue !== 'executable') {
      return err('ILLEGAL_STATE', `${issue.issueId} is not executable: ${risk.explanation}`);
    }
    const { filePath: file, line, rule } = issue;
    if (!file || !line || !rule || !isSafeRelativePath(file)) {
      return err('INSUFFICIENT_CONTEXT', `${issue.issueId} lacks a usable file, line or rule`);
    }
    let lines: string[];
    try {
      lines = readFileSync(resolve(scan.rootPath, file), 'utf8').split(/\r?\n/);
    } catch {
      return err('INSUFFICIENT_CONTEXT', `${file} cannot be read`);
    }
    if (line > lines.length) {
      return err('INSUFFICIENT_CONTEXT', `${file} has no line ${line}; the analysis is out of date`);
    }

    const now = new Date().toISOString();
    const taskId = taskIdOf(input.repositoryId, 'sonar_issue', issue.issueId, input.baseSha);
    const start = Math.max(1, line - SNIPPET_LINES);
    const end = Math.min(lines.length, line + SNIPPET_LINES);
    const build = this.o.commands?.build ?? scan.detectedCommands.build;
    const test = this.o.commands?.test ?? scan.detectedCommands.test;
    const plan: RepairPlan = {
      planId: `p-${taskId}`,
      taskId,
      issueId: issue.issueId,
      kind: 'sonar_issue',
      objective: this.o.redactor.redact(`Resolve ${rule} at ${file}:${line}: ${issue.message}`),
      files: [file],
      contextSnippets: [
        {
          path: file,
          startLine: start,
          endLine: end,
          text: this.o.redactor.redact(lines.slice(start - 1, end).join('\n')),
        },
      ],
      constraints: [`Resolve only this ${rule} issue, near line ${line} of ${file}.`],
      expectedOutcome: `SonarQube no longer reports ${rule} at this place in ${file}`,
      risk,
      // `skip` when no command exists: AcceptancePolicy then decides (doc 03 §3); it is never silently passed.
      verification: {
        build: build ? 'required' : 'skip',
        unitTests: test ? 'required' : 'skip',
        regression: test && this.o.regression !== false ? 'required' : 'skip',
        staticAnalysis: 'required',
        qualityGate: 'required',
        issueResolved: 'required',
      },
      createdAt: now,
    };
    const checked = RepairPlanSchema.safeParse(plan);
    if (!checked.success) {
      return err('ILLEGAL_STATE', `invalid plan: ${checked.error.issues[0]?.path.join('.') ?? 'unknown'}`);
    }
    const task: Task = {
      taskId,
      runId: input.runId,
      kind: 'sonar_issue',
      issueId: issue.issueId,
      title: `${rule} in ${file}`,
      priority: PRIORITY[effectiveSeverity(issue) ?? ''] ?? 'low',
      score: prioritised.score,
      state: 'queued',
      stage: 'repair',
      attempt: 1,
      maxAttempts: input.maxAttempts,
      dependsOn: [],
      discoveryTaskId: input.discoveryTaskId,
      planId: plan.planId,
      createdAt: now,
      updatedAt: now,
    };
    // plan() is synchronous by contract. A lost event must not lose the plan, which the engine persists.
    void this.o.bus
      ?.emit({
        runId: input.runId,
        type: 'plan.created',
        taskId,
        status: 'succeeded',
        data: { planId: plan.planId, risk: { level: risk.level }, issueId: issue.issueId },
      })
      .catch(() => undefined);
    return ok({ plan, task });
  }
}
