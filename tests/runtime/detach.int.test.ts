/**
 * F74: spawns a real detached child process. The child stands in for `dist/cli.js run --internal-child`
 * (Agneay's CLI entry): it writes `session.started` into a jsonl file that the test-only store reads.
 */
import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ExecutionEvent } from '../../src/contracts/events.js';
import { spawnDetached } from '../../src/runtime/Detach.js';
import { isPidAlive } from '../../src/runtime/SessionManager.js';
import { RUN_ID } from '../fakes/fixtures.js';

function fileStore(eventsFile: string) {
  const artifacts = new Map<string, unknown>();
  return {
    artifacts,
    async *readEvents(): AsyncIterable<ExecutionEvent> {
      if (!existsSync(eventsFile)) return;
      for (const line of readFileSync(eventsFile, 'utf8').split('\n'))
        if (line.trim()) yield JSON.parse(line) as ExecutionEvent;
    },
    async writeArtifact(_runId: string, rel: string, data: unknown) {
      artifacts.set(rel, data);
      return { ok: true as const, value: rel };
    },
  };
}

function childScript(dir: string, body: string): string {
  const p = join(dir, 'child.mjs');
  writeFileSync(p, body);
  return p;
}

describe('F74 Background Processing', () => {
  it('detached child starts, parent sees session.started, returns its pid', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ng-detach-'));
    const events = join(dir, 'events.jsonl');
    const entry = childScript(
      dir,
      `import { appendFileSync } from 'node:fs';
       const id = process.argv[process.argv.indexOf('--run-id') + 1];
       appendFileSync(${JSON.stringify(events)}, JSON.stringify({ type: 'session.started', runId: id, data: {} }) + '\\n');
       setTimeout(() => process.exit(0), 1500);`,
    );
    const store = fileStore(events);
    const r = await spawnDetached(
      {
        runId: RUN_ID,
        entry,
        args: ['run'],
        logPath: join(dir, 'night-shift.log'),
        cwd: dir,
        waitMs: 10_000,
      },
      store,
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(isPidAlive(r.value.pid)).toBe(true); // still running after the parent call returned
  }, 20_000);

  it('a child that exits before session.started is reported as a failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ng-detach-'));
    const entry = childScript(dir, `console.error('boom'); process.exit(3);`);
    const r = await spawnDetached(
      {
        runId: RUN_ID,
        entry,
        args: ['run'],
        logPath: join(dir, 'night-shift.log'),
        cwd: dir,
        waitMs: 10_000,
      },
      fileStore(join(dir, 'none.jsonl')),
    );
    expect(!r.ok && r.error.code).toBe('COMMAND_FAILED');
    expect(readFileSync(join(dir, 'night-shift.log'), 'utf8')).toContain('boom');
  }, 20_000);

  it('session.failed_to_start from the child is surfaced with its error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ng-detach-'));
    const events = join(dir, 'events.jsonl');
    appendFileSync(
      events,
      JSON.stringify({
        type: 'session.failed_to_start',
        runId: RUN_ID,
        error: { code: 'OMEGA_INIT_FAILED', message: 'no key' },
        data: {},
      }) + '\n',
    );
    const entry = childScript(dir, `setTimeout(() => process.exit(0), 1000);`);
    const r = await spawnDetached(
      { runId: RUN_ID, entry, args: ['run'], logPath: join(dir, 'l.log'), cwd: dir, waitMs: 10_000 },
      fileStore(events),
    );
    expect(!r.ok && r.error.code).toBe('OMEGA_INIT_FAILED');
  }, 20_000);

  it("a resumed child that fails is not taken for working because of the earlier process's events", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ng-detach-'));
    const events = join(dir, 'events.jsonl');
    appendFileSync(
      events,
      JSON.stringify({ type: 'session.started', seq: 1, runId: RUN_ID, data: {} }) + '\n',
    );
    const all = fileStore(events);
    const store = {
      async *readEvents(_: string, f: { afterSeq?: number } = {}): AsyncIterable<ExecutionEvent> {
        for await (const e of all.readEvents()) if (e.seq > (f.afterSeq ?? 0)) yield e;
      },
    };
    const entry = childScript(dir, `process.exit(6);`);
    const logPath = join(dir, 'l.log');
    const r = await spawnDetached(
      {
        runId: RUN_ID,
        entry,
        args: ['resume'],
        logPath,
        cwd: dir,
        waitMs: 10_000,
        afterSeq: 1,
        startedBy: ['recovery.completed'],
      },
      store,
    );
    expect(!r.ok && r.error).toMatchObject({ code: 'COMMAND_FAILED', details: { exitCode: 6 } });
  }, 20_000);
});
