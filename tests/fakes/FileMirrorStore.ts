/**
 * TEST-ONLY. MemoryStateStore that also mirrors what it holds to the documented run layout
 * (INTEGRATION_MATRIX §6.2: runs/<runId>/state.json, events.jsonl, artifacts such as heartbeat.json and
 * pid.json), so a SECOND process can observe a run the way `nightguard status` will. It is not Deeraj's
 * FileStateStore and not a persistence implementation: no recovery, checkpoints stay in memory, and it
 * lives under tests/. `readEvents` and `loadFromDisk` read the files, so they work across processes.
 */
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Result, RunId } from '../../src/contracts/common.js';
import type { ExecutionEvent } from '../../src/contracts/events.js';
import type { MaintenanceSession } from '../../src/contracts/orchestration.js';
import type { RunState } from '../../src/contracts/persistence.js';
import { makeError } from '../../src/core/errors.js';
import { MemoryStateStore } from './MemoryStateStore.js';

const SHARING_ERRORS = new Set(['EPERM', 'EACCES', 'EBUSY']);
function atomicWrite(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  for (let i = 0; ; i++) {
    try {
      renameSync(tmp, path);
      return;
    } catch (err) {
      // Windows: the reader (or a virus scanner) has it open. Waits like src/persistence/atomicWrite.ts, about 2 s.
      if (i >= 20 || !SHARING_ERRORS.has((err as NodeJS.ErrnoException).code ?? '')) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(10 * (i + 1), 150));
    }
  }
}

export class FileMirrorStore extends MemoryStateStore {
  constructor(readonly runsDir: string) {
    super();
  }

  private mirror(runId: RunId): void {
    const s = this.states.get(runId);
    if (s) atomicWrite(join(this.runsDir, runId, 'state.json'), JSON.stringify(s));
  }

  override async createRun(session: MaintenanceSession): Promise<RunState> {
    const s = await super.createRun(session);
    this.mirror(session.runId);
    return s;
  }

  override async update(runId: RunId, mutate: (s: RunState) => void): Promise<RunState> {
    const s = await super.update(runId, mutate);
    this.mirror(runId);
    return s;
  }

  override async appendEvent(e: ExecutionEvent): Promise<ExecutionEvent> {
    const stored = await super.appendEvent(e);
    const path = join(this.runsDir, e.runId, 'events.jsonl');
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, JSON.stringify(stored) + '\n');
    return stored;
  }

  override async writeArtifact(runId: RunId, relPath: string, data: unknown): Promise<Result<string>> {
    const r = await super.writeArtifact(runId, relPath, data);
    if (r.ok) atomicWrite(join(this.runsDir, runId, relPath), JSON.stringify(data));
    return r;
  }

  override async *readEvents(runId: RunId, opts?: { afterSeq?: number }): AsyncIterable<ExecutionEvent> {
    let text: string;
    try {
      text = readFileSync(join(this.runsDir, runId, 'events.jsonl'), 'utf8');
    } catch {
      return;
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let e: ExecutionEvent;
      try {
        e = JSON.parse(line) as ExecutionEvent;
      } catch {
        continue; // a line still being written by the other process
      }
      if (e.seq > (opts?.afterSeq ?? 0)) yield e;
    }
  }

  /** load() as another process sees it: from runs/<runId>/state.json. */
  async loadFromDisk(runId: RunId): Promise<Result<RunState>> {
    try {
      return {
        ok: true,
        value: JSON.parse(readFileSync(join(this.runsDir, runId, 'state.json'), 'utf8')) as RunState,
      };
    } catch {
      return {
        ok: false,
        error: makeError('RUN_NOT_FOUND', `no run ${runId}`, 'tests/fake', 'loadFromDisk'),
      };
    }
  }
}
