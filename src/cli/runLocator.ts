import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  err,
  makeError,
  ok,
  RunStateSchema,
  STATE_SCHEMA_VERSION,
  type Result,
  type RunId,
  type RunState,
  type SessionState,
} from '../contracts/index.js';
import { reportError } from '../logging/Logger.js';

export interface RunIndexEntry {
  runId: RunId;
  state: SessionState;
  startedAt: string;
}

export function resolveRunsDir(
  cwd: string,
  cliRunsDir?: string,
  envRunsDir?: string,
  configRunsDir?: string,
): string {
  const raw = cliRunsDir ?? envRunsDir ?? configRunsDir ?? 'runs';
  return resolve(cwd, raw);
}

export function listRunEntries(runsDir: string): RunIndexEntry[] {
  const indexPath = join(runsDir, 'index.json');
  if (existsSync(indexPath)) {
    try {
      const parsed = JSON.parse(readFileSync(indexPath, 'utf8'));
      if (Array.isArray(parsed)) {
        return (parsed as RunIndexEntry[]).sort((a, b) =>
          (b.startedAt ?? '').localeCompare(a.startedAt ?? ''),
        );
      }
    } catch (e) {
      reportError(e, undefined, { component: 'cli/runLocator', operation: 'listRunEntries', details: { indexPath } });
    }
  }

  if (!existsSync(runsDir)) return [];

  const entries: RunIndexEntry[] = [];
  for (const name of readdirSync(runsDir)) {
    const full = join(runsDir, name);
    try {
      if (!statSync(full).isDirectory()) continue;
    } catch {
      continue;
    }
    const statePath = join(full, 'state.json');
    if (existsSync(statePath)) {
      try {
        const raw = JSON.parse(readFileSync(statePath, 'utf8')) as {
          session?: { runId?: string; state?: SessionState; startedAt?: string };
        };
        entries.push({
          runId: raw.session?.runId ?? name,
          state: raw.session?.state ?? 'interrupted',
          startedAt: raw.session?.startedAt ?? '',
        });
      } catch {
        entries.push({ runId: name, state: 'interrupted', startedAt: '' });
      }
    } else if (name.startsWith('ng-')) {
      entries.push({ runId: name, state: 'interrupted', startedAt: '' });
    }
  }

  return entries.sort((a, b) =>
    (b.startedAt || b.runId).localeCompare(a.startedAt || a.runId),
  );
}

export function resolveRunId(runsDir: string, explicitRunId?: string): Result<RunId> {
  if (explicitRunId) {
    const runDir = join(runsDir, explicitRunId);
    if (!existsSync(runDir)) {
      return err(
        makeError({
          code: 'RUN_NOT_FOUND',
          category: 'not_found',
          message: `Run "${explicitRunId}" not found in ${runsDir}.`,
          component: 'cli/runLocator',
          operation: 'resolveRunId',
          retryable: false,
          runId: explicitRunId,
          details: { runsDir, runId: explicitRunId },
        }),
      );
    }
    return ok(explicitRunId);
  }

  const runs = listRunEntries(runsDir);
  const latest = runs[0];
  if (!latest) {
    return err(
      makeError({
        code: 'RUN_NOT_FOUND',
        category: 'not_found',
        message: `No NightGuard runs found in ${runsDir}.`,
        component: 'cli/runLocator',
        operation: 'resolveRunId',
        retryable: false,
        details: { runsDir },
      }),
    );
  }
  return ok(latest.runId);
}

export function loadValidatedRunState(runsDir: string, runId: RunId): Result<RunState> {
  const runDir = join(runsDir, runId);
  const statePath = join(runDir, 'state.json');

  if (!existsSync(runDir) || !existsSync(statePath)) {
    return err(
      makeError({
        code: 'RUN_NOT_FOUND',
        category: 'not_found',
        message: `Run state file not found for "${runId}" at ${statePath}.`,
        component: 'cli/runLocator',
        operation: 'loadValidatedRunState',
        retryable: false,
        runId,
        details: { statePath },
      }),
    );
  }

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(statePath, 'utf8'));
  } catch (e) {
    return err(
      makeError({
        code: 'STATE_CORRUPT',
        category: 'state',
        message: `State file ${statePath} contains invalid JSON: ${e instanceof Error ? e.message : String(e)}`,
        component: 'cli/runLocator',
        operation: 'loadValidatedRunState',
        retryable: false,
        runId,
        details: { statePath },
      }),
    );
  }

  if (
    typeof raw === 'object' &&
    raw !== null &&
    'schemaVersion' in raw &&
    (raw as { schemaVersion: unknown }).schemaVersion !== STATE_SCHEMA_VERSION
  ) {
    return err(
      makeError({
        code: 'STATE_INCOMPATIBLE',
        category: 'state',
        message: `State file ${statePath} has schemaVersion ${String((raw as { schemaVersion: unknown }).schemaVersion)}; expected ${STATE_SCHEMA_VERSION}.`,
        component: 'cli/runLocator',
        operation: 'loadValidatedRunState',
        retryable: false,
        runId,
        details: { statePath },
      }),
    );
  }

  const parsed = RunStateSchema.safeParse(raw);
  if (!parsed.success) {
    return err(
      makeError({
        code: 'STATE_CORRUPT',
        category: 'state',
        message: `State file ${statePath} failed schema validation: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
        component: 'cli/runLocator',
        operation: 'loadValidatedRunState',
        retryable: false,
        runId,
        details: { statePath },
      }),
    );
  }

  return ok(parsed.data as unknown as RunState);
}
