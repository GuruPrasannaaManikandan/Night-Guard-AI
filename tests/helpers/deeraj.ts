/** TEST-ONLY helpers for Deeraj's modules: a real FileStateStore + real EventBus + real TaskStateMachine. */
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Task } from '../../src/contracts/tasks.js';
import type { VerificationEvidence } from '../../src/contracts/verification.js';
import { TaskStateMachine } from '../../src/core/tasks/TaskStateMachine.js';
import { DefaultEventBus } from '../../src/orchestration/EventBus.js';
import { FileStateStore } from '../../src/persistence/FileStateStore.js';
import { REDACTOR, RUN_ID, session } from '../fakes/fixtures.js';

export const tmpDir = (p = 'ng-'): string => mkdtempSync(path.join(os.tmpdir(), p));

export async function fileHarness(tasks: Task[] = [], runsDir = tmpDir()) {
  const store = new FileStateStore({ runsDir });
  await store.createRun(session());
  await store.update(RUN_ID, (s) => {
    for (const t of tasks) s.tasks[t.taskId] = structuredClone(t);
  });
  const bus = new DefaultEventBus({ store, redactor: REDACTOR });
  const sm = new TaskStateMachine({ store, bus });
  return { store, bus, sm, runsDir };
}

export async function eventTypes(store: FileStateStore, runId = RUN_ID): Promise<string[]> {
  const out: string[] = [];
  for await (const e of store.readEvents(runId)) out.push(e.type);
  return out;
}

export function passingEvidence(rev = 'r1', taskId = 't-0000000000000001'): VerificationEvidence {
  return {
    taskId,
    revision: rev,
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
      defaultBranchShaBefore: 'd',
      defaultBranchShaAfter: 'd',
      outOfScopeFiles: [],
    },
    build: { status: 'passed', revision: rev },
    tests: { status: 'passed', revision: rev, failingTests: [] },
    regression: { status: 'passed', baselineAvailable: true, newFailures: [], fixed: [], revision: rev },
    analysis: { status: 'success', projectKey: 'k', revision: rev, analysisId: 'a1' },
    qualityGate: {
      status: 'passed',
      sonarStatus: 'OK',
      conditions: [],
      retrievedAt: new Date().toISOString(),
    },
    issueResolution: { issueId: 'sonar:x', taskId, revision: rev, resolved: 'yes', evidence: 'closed' },
  };
}
