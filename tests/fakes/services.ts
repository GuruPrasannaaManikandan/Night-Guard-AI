/**
 * TEST-ONLY fakes of other owners' services (Chetan, Deeraj, Agneay), for orchestration tests.
 * They implement the transcribed ports in src/orchestration/ports.ts; none of them ships.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NightGuardError } from '../../src/contracts/common.js';
import { taskIdOf } from '../../src/contracts/ids.js';
import type { MaintenanceIssue, RepairPlan } from '../../src/contracts/maintenance.js';
import type { MorningReport } from '../../src/contracts/report.js';
import type { RepairExecution } from '../../src/contracts/repair.js';
import type { Task } from '../../src/contracts/tasks.js';
import type { VerificationResult } from '../../src/contracts/verification.js';
import type { RunServices } from '../../src/orchestration/composition.js';
import type { RetryPolicy, TaskRegistry } from '../../src/orchestration/ports.js';
import type { MemoryStateStore } from './MemoryStateStore.js';
import { RUN_ID } from './fixtures.js';

export const REPO_ID = 'abcdef123456';
export const BASE_SHA = 'b'.repeat(40);

export const retryPolicy: RetryPolicy = {
  decide: (e: NightGuardError, attempt: number, max: number) =>
    e.retryable && attempt < max
      ? { retry: true, delayMs: 0, reason: e.code, nextState: 'retry_pending' }
      : { retry: false, delayMs: 0, reason: e.code, nextState: 'failed' },
};

/** Fake of Deeraj's TaskRegistry: dedup by taskId, inserts `queued` attempt 1 (D8). */
export function memoryRegistry(store: MemoryStateStore): TaskRegistry & { created: string[] } {
  const created: string[] = [];
  return {
    created,
    async upsert(runId, candidate) {
      const existing = (await store.load(runId)).ok
        ? store.states.get(runId)?.tasks[candidate.taskId]
        : undefined;
      if (existing)
        return { taskId: candidate.taskId, action: 'linked_existing', existingState: existing.state };
      await store.update(runId, (s) => {
        s.tasks[candidate.taskId] = { ...candidate, state: 'queued', attempt: 1 };
      });
      created.push(candidate.taskId);
      return { taskId: candidate.taskId, action: 'created' };
    },
  };
}

export function issue(key: string, file = `src/${key}.ts`): MaintenanceIssue {
  return {
    issueId: `sonar:${key}`,
    source: 'sonarqube',
    category: 'code_smell',
    filePath: file,
    rule: 'ts:S1',
    message: `fix ${key}`,
    raw: {},
  };
}

export interface FakeOptions {
  issues?: MaintenanceIssue[];
  /** decision per verify call, by issue key; default accepted */
  verdicts?: Record<string, ('accepted' | 'rejected')[]>;
  /** node -e script run as "tirion"; default prints and exits 0 */
  tirionScript?: string;
  tirionTimeoutMs?: number;
}

export function fakeServices(
  store: MemoryStateStore,
  o: FakeOptions = {},
): RunServices & { calls: string[] } {
  const calls: string[] = [];
  const root = mkdtempSync(join(tmpdir(), 'ng-test-'));
  const issues = o.issues ?? [issue('A'), issue('B')];
  const verdictCalls = new Map<string, number>();
  const plans = new Map<string, RepairPlan>();
  const now = () => new Date().toISOString();
  return {
    calls,
    store,
    retry: retryPolicy,
    registry: memoryRegistry(store),
    repository: {
      async connect(path) {
        calls.push('repository.connect');
        return {
          ok: true,
          value: {
            repositoryId: REPO_ID,
            rootPath: path,
            gitDir: `${path}/.git`,
            remotes: [],
            connectedAt: now(),
          },
        };
      },
      getContext: () => ({
        repositoryId: REPO_ID,
        rootPath: root,
        gitDir: '',
        remotes: [],
        connectedAt: now(),
      }),
    },
    scanner: {
      async scan(ctx) {
        calls.push('scanner.scan');
        return {
          rootPath: ctx.rootPath,
          scannedAt: now(),
          files: [{ path: 'src/A.ts', sizeBytes: 10 }],
          manifests: [],
          projectTypes: ['node'],
          detectedCommands: {},
          warnings: [],
          truncated: false,
        };
      },
    },
    branches: {
      async detect() {
        calls.push('branches.detect');
        return {
          ok: true,
          value: {
            current: 'main',
            detached: false,
            headSha: BASE_SHA,
            defaultBranch: 'main',
            defaultBranchSha: BASE_SHA,
            protectedBranches: ['main'],
            localBranches: ['main'],
            repairBranches: [],
            source: 'config',
          },
        };
      },
    },
    issues: {
      async discover() {
        calls.push('issues.discover');
        return {
          ok: true,
          value: {
            issues,
            meta: {
              total: issues.length,
              fetched: issues.length,
              complete: true,
              pages: 1,
              retrievedAt: now(),
            },
          },
        };
      },
    },
    risk: {
      assess: (i) => ({
        issueId: i.issueId,
        level: 'low',
        repairable: true,
        factors: [],
        explanation: 'rule based',
        assessedAt: now(),
      }),
    },
    prioritiser: {
      prioritise: (items) =>
        items.map(({ issue: i }, n) => ({
          issueId: i.issueId,
          score: 100 - n,
          rank: n + 1,
          rationale: 'test',
          queue: 'executable' as const,
        })),
    },
    planner: {
      plan(input) {
        calls.push(`planner.plan:${input.issue.issueId}`);
        const taskId = taskIdOf(input.repositoryId, 'sonar_issue', input.issue.issueId, input.baseSha);
        const plan: RepairPlan = {
          planId: `p-${taskId}`,
          taskId,
          issueId: input.issue.issueId,
          kind: 'sonar_issue',
          objective: input.issue.message,
          files: input.issue.filePath ? [input.issue.filePath] : [],
          contextSnippets: [],
          constraints: [],
          expectedOutcome: 'issue resolved',
          risk: input.risk,
          verification: {
            build: 'required',
            unitTests: 'required',
            regression: 'optional',
            staticAnalysis: 'required',
            qualityGate: 'required',
            issueResolved: 'required',
          },
          createdAt: now(),
        };
        plans.set(taskId, plan);
        const task: Task = {
          taskId,
          runId: input.runId,
          kind: 'sonar_issue',
          issueId: input.issue.issueId,
          title: input.issue.message,
          priority: 'medium',
          score: input.prioritised.score,
          state: 'queued',
          stage: 'repair',
          attempt: 1,
          maxAttempts: input.maxAttempts,
          dependsOn: [],
          planId: plan.planId,
          discoveryTaskId: input.discoveryTaskId,
          createdAt: now(),
          updatedAt: now(),
        };
        return { ok: true, value: { plan, task } };
      },
    },
    verification: {
      async verify(execution: RepairExecution): Promise<VerificationResult> {
        const key = plans.get(execution.taskId)?.issueId.replace('sonar:', '') ?? '?';
        const n = verdictCalls.get(key) ?? 0;
        verdictCalls.set(key, n + 1);
        const decision = o.verdicts?.[key]?.[n] ?? 'accepted';
        calls.push(`verify:${key}:${decision}`);
        return {
          taskId: execution.taskId,
          executionId: execution.executionId,
          revision: `rev-${n}`,
          decision,
          reasons: decision === 'rejected' ? ['tests_failed'] : [],
          evidence: {} as VerificationResult['evidence'],
          decidedAt: now(),
        };
      },
    },
    reportBuilder: {
      async build(runId) {
        calls.push('report.build');
        return { ok: true, value: { runId } as unknown as MorningReport };
      },
    },
    reportRenderer: {
      async renderAll(_r, narrative) {
        calls.push(`report.render:${narrative ? 'narrative' : 'none'}`);
        return { ok: true, value: ['report.md', 'report.json', 'report.html'] };
      },
    },
    workspaces: {
      async create(task, baseSha) {
        calls.push(`ws.create:${task.issueId}`);
        return {
          ok: true,
          value: { path: root, branch: `nightguard/${RUN_ID}/${task.taskId}`, baseSha, createdAt: now() },
        };
      },
      async reset() {
        calls.push('ws.reset');
      },
      async verifyIsolation() {
        return {
          verified: true,
          defaultBranchShaBefore: BASE_SHA,
          defaultBranchShaAfter: BASE_SHA,
          outOfScopeFiles: [],
        };
      },
      async commit(_ws, task) {
        calls.push(`ws.commit:${task.issueId}`);
        return 'c'.repeat(40);
      },
      async push() {
        calls.push('ws.push');
        return { ok: true, value: undefined };
      },
      async remove() {},
    },
    prs: {
      async createForAcceptedTask(task) {
        if (task.state !== 'accepted') throw new Error(`PrService guard: task is ${task.state}`);
        calls.push(`pr:${task.issueId}`);
        return {
          ok: true,
          value: {
            number: 7,
            url: 'https://example.test/pr/7',
            head: 'h',
            base: 'main',
            draft: true,
            createdAt: now(),
            reused: false,
          },
        };
      },
    },
    repair: {
      async prepare(plan, ws, attempt) {
        const prompt = {
          promptId: `pr-${plan.taskId}-${attempt}`,
          taskId: plan.taskId,
          templateVersion: 'repair.v1' as const,
          text: `repair ${plan.issueId}`,
          sha256: '0',
          path: 'p',
        };
        return {
          ok: true,
          value: {
            prompt,
            invocation: {
              executionId: `x-${plan.taskId}-${attempt}-repair`,
              taskId: plan.taskId,
              runId: RUN_ID,
              attempt,
              workspace: ws,
              prompt,
              timeoutSec: 900,
            },
          },
        };
      },
      async complete(inv, sup) {
        calls.push(`tirion:${sup.status}:${sup.exitCode}`);
        const succeeded = sup.status === 'succeeded';
        return {
          executionId: inv.executionId,
          taskId: inv.taskId,
          runId: inv.runId,
          attempt: inv.attempt,
          promptId: inv.prompt.promptId,
          status: succeeded
            ? 'succeeded'
            : sup.status === 'timed_out'
              ? 'timed_out'
              : sup.status === 'cancelled'
                ? 'cancelled'
                : 'failed',
          ...(succeeded
            ? {
                changeSet: {
                  files: [{ path: 'src/A.ts', status: 'M' as const }],
                  diffStat: '1 file',
                  patchPath: 'x.patch',
                },
              }
            : {}),
          startedAt: now(),
          endedAt: now(),
        };
      },
      async checkIssueResolved(plan) {
        return { issueId: plan.issueId, taskId: plan.taskId, revision: 'r', resolved: 'yes', evidence: '' };
      },
    },
    tirion: {
      async preflight() {
        return { ok: true, value: { version: 'fake', authConfigured: true } };
      },
      buildArgs: (inv) => ({
        command: process.execPath,
        args: [
          '-e',
          o.tirionScript ??
            "process.stdin.resume();process.stdin.on('end',()=>{console.log('fixed');process.exit(0)})",
        ],
        stdin: inv.prompt.text,
        resultFile: 'result.json',
      }),
      parseResult: () => ({ exitCode: 0, outputStatus: 'available' }),
      mapExit: () => ({ nextState: 'verifying' }),
    },
  };
}
