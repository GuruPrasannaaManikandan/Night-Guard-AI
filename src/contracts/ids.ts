/**
 * Identifier formats — INTEGRATION_MATRIX §6.1, plus the D1 discovery task id.
 * Pure functions only (node:crypto), so every module derives identical ids.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { DiscoveryTaskId, RunId, TaskId } from './common.js';
import type { TaskKind, TaskStage } from './tasks.js';

export const RUN_ID_RE = /^ng-\d{8}-\d{6}-[0-9a-f]{6}$/;
export const TASK_ID_RE = /^t-[0-9a-f]{16}$/;
export const DISCOVERY_TASK_ID_RE = /^dt-ng-\d{8}-\d{6}-[0-9a-f]{6}-\d{3}$/;

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
const pad = (n: number, w = 2): string => String(n).padStart(w, '0');

/** `ng-<yyyyMMdd>-<HHmmss>-<6 lowercase hex>` (UTC). */
export function newRunId(now: Date = new Date(), rand: string = randomBytes(3).toString('hex')): RunId {
  const d = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}`;
  const t = `${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  return `ng-${d}-${t}-${rand}`;
}

/** sha256(normalised origin URL or absolute root path), first 12 hex. */
export function repositoryIdOf(originUrlOrRoot: string): string {
  const normalised = originUrlOrRoot
    .trim()
    .replace(/\.git$/, '')
    .replace(/\/+$/, '')
    .toLowerCase();
  return sha256(normalised).slice(0, 12);
}

/** `t-` + first 16 hex of sha256(repositoryId + kind + issueId + baseSha) — deterministic, so dedup works. */
export function taskIdOf(repositoryId: string, kind: TaskKind, issueId: string, baseSha: string): TaskId {
  return `t-${sha256(repositoryId + kind + issueId + baseSha).slice(0, 16)}`;
}

const KIND_PREFIX: Record<TaskKind, string> = {
  sonar_issue: 'sonar',
  pr_failure: 'pr',
  flaky_test: 'flaky',
  dependency_update: 'dep',
};
/** Branch-safe `<kind>-<first 8 of taskId hex>`, e.g. `sonar-3f9a01bc`. */
export function taskKeyOf(kind: TaskKind, taskId: TaskId): string {
  return `${KIND_PREFIX[kind]}-${taskId.slice(2, 10)}`;
}

/** `x-<taskId>-<attempt>-<stage>`; for discovery the id is a DiscoveryTaskId (D1). */
export function executionIdOf(id: TaskId | DiscoveryTaskId, attempt: number, stage: TaskStage): string {
  return `x-${id}-${attempt}-${stage}`;
}

/** D1: `dt-<runId>-<cycle, 3 digits>`. */
export function discoveryTaskIdOf(runId: RunId, cycle: number): DiscoveryTaskId {
  if (!Number.isInteger(cycle) || cycle < 1 || cycle > 999) {
    throw new RangeError(`discovery cycle must be an integer in 1..999, got ${cycle}`);
  }
  return `dt-${runId}-${String(cycle).padStart(3, '0')}`;
}

export function checkpointIdOf(runId: RunId, seq: number): string {
  return `${runId}#${seq}`;
}

export const isTaskId = (s: string): boolean => TASK_ID_RE.test(s);
export const isDiscoveryTaskId = (s: string): boolean => DISCOVERY_TASK_ID_RE.test(s);
export const isRunId = (s: string): boolean => RUN_ID_RE.test(s);
