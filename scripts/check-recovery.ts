/**
 * Pull-the-plug pass criteria (a), (b), (d) from doc 03 §9, computed from raw run files only.
 *
 *   node --experimental-strip-types scripts/check-recovery.ts <runDir> <state-at-kill.json>
 *
 * (a) tasks accepted before the kill are not re-executed: no `tirion.started` for them after `recovery.started`;
 * (b) each task that was `running` at the kill keeps its taskId and resumes with attempt + 1
 *     (a later ordinary retry may raise it further);
 * (d) report.json `recoveries[0]` lists the same task sets as the persisted recovery record.
 * Exit 0 when all pass, 1 otherwise. Self-contained (node built-ins only) so it runs without a build step.
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export interface MiniTask {
  taskId: string;
  state: string;
  attempt: number;
}
export interface MiniState {
  tasks: Record<string, MiniTask>;
}
export interface MiniEvent {
  seq: number;
  type: string;
  taskId?: string;
}
export interface MiniRecovery {
  completed: string[];
  toResume: { taskId: string }[];
  needsHuman: { taskId: string }[];
}
export interface CriterionResult {
  id: 'a' | 'b' | 'd';
  pass: boolean;
  detail: string;
}

const sorted = (xs: string[]): string[] => [...xs].sort();
const sameSet = (x: string[], y: string[]): boolean =>
  JSON.stringify(sorted(x)) === JSON.stringify(sorted(y));

export function checkRecovery(input: {
  before: MiniState;
  after: MiniState;
  events: MiniEvent[];
  record: MiniRecovery | null;
  reportRecovery: MiniRecovery | null;
}): CriterionResult[] {
  const { before, after, events, record, reportRecovery } = input;
  const out: CriterionResult[] = [];
  const beforeTasks = Object.values(before.tasks);

  const recStart = events.find((e) => e.type === 'recovery.started');
  const accepted = beforeTasks.filter((t) => t.state === 'accepted').map((t) => t.taskId);
  if (!recStart) {
    out.push({ id: 'a', pass: false, detail: 'no recovery.started event' });
  } else {
    const rerun = events.filter(
      (e) => e.seq > recStart.seq && e.type === 'tirion.started' && e.taskId && accepted.includes(e.taskId),
    );
    out.push({
      id: 'a',
      pass: accepted.length > 0 && rerun.length === 0,
      detail:
        accepted.length === 0
          ? 'no task was accepted before the kill'
          : rerun.length === 0
            ? `${accepted.length} accepted task(s) not re-executed`
            : `re-executed after recovery: ${[...new Set(rerun.map((e) => e.taskId))].join(', ')}`,
    });
  }

  const interrupted = beforeTasks.filter((t) => t.state === 'running');
  const bad = interrupted.filter((t) => {
    const now = after.tasks[t.taskId];
    return !now || now.attempt < t.attempt + 1;
  });
  out.push({
    id: 'b',
    pass: interrupted.length > 0 && bad.length === 0,
    detail:
      interrupted.length === 0
        ? 'no task was running at the kill'
        : bad.length === 0
          ? interrupted
              .map((t) => `${t.taskId}: attempt ${t.attempt} -> ${after.tasks[t.taskId]?.attempt}`)
              .join('; ')
          : bad
              .map(
                (t) =>
                  `${t.taskId}: expected attempt >= ${t.attempt + 1}, got ${after.tasks[t.taskId]?.attempt ?? 'missing'}`,
              )
              .join('; '),
  });

  if (!record || !reportRecovery) {
    out.push({
      id: 'd',
      pass: false,
      detail: !record ? 'no persisted recovery record' : 'report.json has no recoveries[0]',
    });
  } else {
    const diffs: string[] = [];
    if (!sameSet(record.completed, reportRecovery.completed)) diffs.push('completed');
    const ids = (r: MiniRecovery, k: 'toResume' | 'needsHuman') => r[k].map((x) => x.taskId);
    if (!sameSet(ids(record, 'toResume'), ids(reportRecovery, 'toResume'))) diffs.push('toResume');
    if (!sameSet(ids(record, 'needsHuman'), ids(reportRecovery, 'needsHuman'))) diffs.push('needsHuman');
    out.push({
      id: 'd',
      pass: diffs.length === 0,
      detail:
        diffs.length === 0
          ? 'report recoveries[0] matches the recovery record'
          : `differs in: ${diffs.join(', ')}`,
    });
  }
  return out;
}

const readJson = <T>(p: string): T => JSON.parse(readFileSync(p, 'utf8')) as T;

/** First recovery record written in the run (recovery/<ts>.json; last-applied.json is not a record). */
export function firstRecoveryRecord(runDir: string): MiniRecovery | null {
  const dir = join(runDir, 'recovery');
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.json') && f !== 'last-applied.json')
    .sort();
  return files[0] ? readJson<MiniRecovery>(join(dir, files[0])) : null;
}

function main(argv: string[]): number {
  const [runDir, beforePath] = argv;
  if (!runDir || !beforePath) {
    process.stderr.write('usage: check-recovery.ts <runDir> <state-at-kill.json>\n');
    return 2;
  }
  const events = readFileSync(join(runDir, 'events.jsonl'), 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as MiniEvent];
      } catch {
        return []; // truncated tail line from the kill
      }
    });
  const reportPath = [join(runDir, 'report.json'), join(runDir, 'report', 'report.json')].find(existsSync);
  const report = reportPath ? readJson<{ recoveries?: MiniRecovery[] }>(reportPath) : null;
  const results = checkRecovery({
    before: readJson<MiniState>(beforePath),
    after: readJson<MiniState>(join(runDir, 'state.json')),
    events,
    record: firstRecoveryRecord(runDir),
    reportRecovery: report?.recoveries?.[0] ?? null,
  });
  for (const r of results) process.stdout.write(`${r.pass ? 'PASS' : 'FAIL'} (${r.id}) ${r.detail}\n`);
  return results.every((r) => r.pass) ? 0 : 1;
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop() ?? '')) {
  process.exitCode = main(process.argv.slice(2));
}
