/** TEST-ONLY builders for contract objects. */
import { newRunId, taskIdOf } from '../../src/contracts/ids.js';
import type { MaintenanceSession } from '../../src/contracts/orchestration.js';
import type { Task, TaskDependency } from '../../src/contracts/tasks.js';
import type { VerificationResult } from '../../src/contracts/verification.js';
import { DefaultEventBus } from '../../src/orchestration/EventBus.js';
import { MemoryStateStore } from './MemoryStateStore.js';

export const RUN_ID = newRunId(new Date('2026-12-22T01:30:05.000Z'), 'a1b2c3');
export const REDACTOR = { redact: (s: string) => s.replace(/ghp_[A-Za-z0-9]{20,}/g, '[REDACTED]') };

export function session(runId = RUN_ID): MaintenanceSession {
  return {
    runId,
    repositoryId: 'abcdef123456',
    state: 'starting',
    startedAt: new Date().toISOString(),
    baseSha: 'b'.repeat(40),
    options: {
      unattended: true,
      detach: false,
      maxDurationMinutes: 30,
      maxTasks: 20,
      dryRun: false,
      workflows: ['tech_debt'],
    },
    configHash: 'c'.repeat(64),
    host: { hostname: 'test', pid: process.pid, platform: process.platform, node: process.version },
  };
}

export function task(issue: string, over: Partial<Task> = {}, deps: TaskDependency[] = []): Task {
  const now = new Date().toISOString();
  return {
    taskId: taskIdOf('abcdef123456', 'sonar_issue', `sonar:${issue}`, 'b'.repeat(40)),
    runId: RUN_ID,
    kind: 'sonar_issue',
    issueId: `sonar:${issue}`,
    title: `fix ${issue}`,
    priority: 'medium',
    score: 1,
    state: 'queued',
    stage: 'repair',
    attempt: 1,
    maxAttempts: 2,
    dependsOn: deps,
    createdAt: now,
    updatedAt: now,
    ...over,
  };
}

export function verdict(t: Task, decision: 'accepted' | 'rejected'): VerificationResult {
  return {
    taskId: t.taskId,
    executionId: `x-${t.taskId}-${t.attempt}-verify`,
    revision: 'r1',
    decision,
    reasons: decision === 'rejected' ? ['build_failed'] : [],
    evidence: {} as VerificationResult['evidence'],
    decidedAt: new Date().toISOString(),
  };
}

export async function harness(tasks: Task[] = []) {
  const store = new MemoryStateStore();
  await store.createRun(session());
  await store.update(RUN_ID, (s) => {
    for (const t of tasks) s.tasks[t.taskId] = structuredClone(t);
  });
  const bus = new DefaultEventBus({ store, redactor: REDACTOR });
  return { store, bus };
}
