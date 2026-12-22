import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type {
  EventBus,
  ISODateTime,
  PrChangeEvent,
  PrSnapshot,
  PullRequestRecord,
  Result,
  RunId,
} from '../contracts/index.js';
import { fail, makeError, ok } from '../core/errors.js';
import type { GitHubAdapter } from '../integrations/github/GitHubAdapter.js';

export interface PrPollOptions {
  snapshotPath?: string;
  previousSnapshot?: PrSnapshot | null;
  fetchChecks?: boolean;
  eventBus?: EventBus;
  runId?: RunId;
}

export interface PrPollResult {
  pullRequests: PullRequestRecord[];
  events: PrChangeEvent[];
  snapshot: PrSnapshot;
}

export function diffPrSnapshots(
  previous: PrSnapshot | null,
  current: PullRequestRecord[],
  detectedAt: ISODateTime = new Date().toISOString(),
): PrChangeEvent[] {
  const events: PrChangeEvent[] = [];
  const prevMap = previous?.pullRequests ?? {};

  for (const pr of current) {
    const prev = prevMap[pr.number];
    if (!prev) {
      if (previous !== null || pr.state === 'open') {
        events.push({
          type: 'opened',
          prNumber: pr.number,
          pr,
          detectedAt,
        });
      }
      continue;
    }

    if (prev.state === 'open' && (pr.state === 'closed' || pr.state === 'merged')) {
      events.push({
        type: 'closed',
        prNumber: pr.number,
        pr,
        previous: prev,
        detectedAt,
      });
    } else if (prev.updatedAt !== pr.updatedAt || prev.headSha !== pr.headSha || prev.state !== pr.state) {
      events.push({
        type: 'updated',
        prNumber: pr.number,
        pr,
        previous: prev,
        detectedAt,
      });
    }
  }

  return events;
}

export function loadPrSnapshot(snapshotPath: string): PrSnapshot | null {
  if (!existsSync(snapshotPath)) return null;
  const raw = readFileSync(snapshotPath, 'utf8');
  return JSON.parse(raw) as PrSnapshot;
}

export function savePrSnapshot(snapshotPath: string, snapshot: PrSnapshot): void {
  mkdirSync(dirname(snapshotPath), { recursive: true });
  const tmpPath = `${snapshotPath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, JSON.stringify(snapshot, null, 2), 'utf8');
  renameSync(tmpPath, snapshotPath);
}

export class PrMonitor {
  private readonly github: GitHubAdapter;

  constructor(github: GitHubAdapter) {
    this.github = github;
  }

  async poll(repository: string, opts: PrPollOptions = {}): Promise<Result<PrPollResult>> {
    const listRes = await this.github.listPullRequests({ state: 'all' });
    if (!listRes.ok) {
      // Never persist a "zero PRs" snapshot on API error (F16 requirement)
      const mapped =
        listRes.error.code === 'GITHUB_UNAVAILABLE'
          ? listRes.error
          : makeError(
              'GITHUB_UNAVAILABLE',
              listRes.error.message,
              listRes.error.component,
              listRes.error.operation,
              {
                details: {
                  ...(listRes.error.details ?? {}),
                  originalCode: listRes.error.code,
                },
              },
            );
      return fail(mapped);
    }

    const pullRequests: PullRequestRecord[] = [];
    for (const pr of listRes.value) {
      if (opts.fetchChecks && pr.state === 'open') {
        const checksRes = await this.github.getChecks(pr.headSha);
        if (checksRes.ok) {
          pullRequests.push({ ...pr, checks: checksRes.value });
        } else {
          pullRequests.push(pr);
        }
      } else {
        pullRequests.push(pr);
      }
    }

    let previousSnapshot: PrSnapshot | null = opts.previousSnapshot ?? null;
    if (previousSnapshot === null && opts.snapshotPath && existsSync(opts.snapshotPath)) {
      previousSnapshot = loadPrSnapshot(opts.snapshotPath);
    }

    const capturedAt = new Date().toISOString();
    const events = diffPrSnapshots(previousSnapshot, pullRequests, capturedAt);

    const prMap: Record<number, PullRequestRecord> = {};
    for (const pr of pullRequests) {
      prMap[pr.number] = pr;
    }

    const snapshot: PrSnapshot = {
      capturedAt,
      repository,
      pullRequests: prMap,
    };

    if (opts.snapshotPath) {
      savePrSnapshot(opts.snapshotPath, snapshot);
    }

    if (opts.eventBus && opts.runId) {
      for (const ev of events) {
        const eventType =
          ev.type === 'opened' ? 'pr.opened' : ev.type === 'closed' ? 'pr.closed' : 'pr.updated';
        await opts.eventBus.emit({
          runId: opts.runId,
          type: eventType,
          status: 'info',
          data: {
            prNumber: ev.prNumber,
            head: ev.pr.head,
            headSha: ev.pr.headSha,
            state: ev.pr.state,
          },
        });
      }
    }

    return ok({ pullRequests, events, snapshot });
  }
}
