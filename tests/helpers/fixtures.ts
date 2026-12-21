import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { MaintenanceSession } from '../../src/contracts/orchestration.js';
import type { Task, TaskState } from '../../src/contracts/tasks.js';
import type { VerificationEvidence } from '../../src/contracts/verification.js';

export const tmpDir = (p = 'ng-') => mkdtempSync(path.join(os.tmpdir(), p));
export const RUN = 'ng-20261222-013005-a1b2c3';

export function session(runId = RUN): MaintenanceSession {
  return {
    runId, repositoryId: 'abcdef012345', state: 'running', startedAt: new Date().toISOString(), baseSha: 'a'.repeat(40),
    options: { unattended: true, detach: false, maxDurationMinutes: 480, maxTasks: 20, dryRun: false, workflows: ['tech_debt'] },
    configHash: 'x', host: { hostname: 'h', pid: 1, platform: 'linux', node: 'v22' },
  };
}

let n = 0;
export function task(state: TaskState = 'queued', over: Partial<Task> = {}): Task {
  const id = `t-${(n++).toString(16).padStart(16, '0')}`;
  const now = new Date().toISOString();
  return {
    taskId: id, runId: RUN, kind: 'sonar_issue', issueId: `sonar:${id}`, title: 'fix', priority: 'high', score: 1,
    state, stage: 'repair', attempt: 1, maxAttempts: 2, dependsOn: [], createdAt: now, updatedAt: now, ...over,
  };
}

export function passingEvidence(rev = 'r1'): VerificationEvidence {
  return {
    taskId: 't-0000000000000001', revision: rev,
    requirements: { build: 'required', unitTests: 'required', regression: 'required', staticAnalysis: 'required', qualityGate: 'required', issueResolved: 'required' },
    isolation: { verified: true, defaultBranchShaBefore: 'd', defaultBranchShaAfter: 'd', outOfScopeFiles: [] },
    build: { status: 'passed', revision: rev },
    tests: { status: 'passed', revision: rev, failingTests: [] },
    regression: { status: 'passed', baselineAvailable: true, newFailures: [], fixed: [], revision: rev },
    analysis: { status: 'success', projectKey: 'k', revision: rev, analysisId: 'a1' },
    qualityGate: { status: 'passed', sonarStatus: 'OK', conditions: [], retrievedAt: new Date().toISOString() },
    issueResolution: { issueId: 'sonar:x', taskId: 't-0000000000000001', revision: rev, resolved: 'yes', evidence: 'closed' },
  };
}
