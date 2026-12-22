import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Result, RunId, SessionState } from '../contracts/index.js';
import { fail, makeError, ok } from '../core/errors.js';
import { reportError } from '../logging/Logger.js';

export interface RunIndexEntry {
  runId: RunId;
  state: SessionState;
  startedAt: string;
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
      reportError(e, undefined, {
        component: 'cli/runLocator',
        operation: 'listRunEntries',
        details: { indexPath },
      });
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

  return entries.sort((a, b) => (b.startedAt || b.runId).localeCompare(a.startedAt || a.runId));
}

export function resolveRunId(runsDir: string, explicitRunId?: string): Result<RunId> {
  if (explicitRunId) {
    const runDir = join(runsDir, explicitRunId);
    if (!existsSync(runDir)) {
      return fail(
        makeError(
          'RUN_NOT_FOUND',
          `Run "${explicitRunId}" not found in ${runsDir}.`,
          'cli/runLocator',
          'resolveRunId',
          { runId: explicitRunId, details: { runsDir, runId: explicitRunId } },
        ),
      );
    }
    return ok(explicitRunId);
  }

  const runs = listRunEntries(runsDir);
  const latest = runs[0];
  if (!latest) {
    return fail(
      makeError(
        'RUN_NOT_FOUND',
        `No NightGuard runs found in ${runsDir}.`,
        'cli/runLocator',
        'resolveRunId',
        { details: { runsDir } },
      ),
    );
  }
  return ok(latest.runId);
}
