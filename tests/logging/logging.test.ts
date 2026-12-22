import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { validateLogFile } from '../../scripts/validate-logs.js';
import type { EventBus, ExecutionEvent } from '../../src/contracts/index.js';
import { makeError } from '../../src/core/errors.js';
import { EventLogSink } from '../../src/logging/EventLogSink.js';
import { createRunLogger, Logger, reportError, setReportErrorHook } from '../../src/logging/Logger.js';
import { Redactor } from '../../src/logging/Redactor.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  setReportErrorHook(null);
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('F79-F82 — Logger, Redactor, EventLogSink, and validate-logs', () => {
  it('F79: run-scoped logger throws when runId is missing and produces valid UTC Z JSONL records', async () => {
    expect(() => new Logger({ component: 'test', requireRunId: true })).toThrow(/runId/i);
    expect(() => createRunLogger({ runId: '   ', component: 'test' })).toThrow(/runId/i);

    const dir = createTempDir('ng-log-f79-');
    const logPath = join(dir, 'nightguard.jsonl');
    const logger = createRunLogger({
      runId: 'ng-20261222-013005-a1b2c3',
      component: 'orchestration',
      filePath: logPath,
    });

    logger.info('session started', { event: 'session.started', status: 'started' });
    logger.child({ component: 'agent', agentId: 'planner', taskId: 't-1234567890abcdef' }).info('assigned', {
      event: 'task.assigned',
    });
    // C1: the id of a discovery step is valid in a log record too
    logger
      .child({ component: 'agent', agentId: 'scout', taskId: 'dt-ng-20261222-013005-a1b2c3-001' })
      .info('discovery started', { event: 'discovery.started' });
    await logger.flush();

    const validation = validateLogFile(logPath);
    expect(validation.valid).toBe(true);
    expect(validation.totalLines).toBe(3);
  });

  it('F80 & F82: records agent lifecycle + recovery sequences and rotates night-shift.log', async () => {
    const dir = createTempDir('ng-log-sink-');
    const runId = 'ng-20261222-013005-a1b2c3';
    const jsonlPath = join(dir, 'nightguard.jsonl');

    const logger = createRunLogger({ runId, component: 'event-sink', filePath: jsonlPath });
    const sink = new EventLogSink({
      runId,
      runDir: dir,
      logger,
      maxLogFileBytes: 260, // tiny threshold to verify rotation
    });

    const listeners: Array<(e: ExecutionEvent) => void> = [];
    const bus: EventBus = {
      emit: async (e) => {
        const full: ExecutionEvent = {
          ...e,
          eventId: `ev-${Date.now()}-${Math.random()}`,
          seq: listeners.length + 1,
          ts: new Date().toISOString(),
        };
        for (const fn of listeners) fn(full);
        return full;
      },
      subscribe: (fn) => {
        listeners.push(fn);
        return () => {};
      },
    };

    sink.attach(bus);

    // Agent lifecycle (F80)
    const hooks = sink.createOmegaHooks();
    hooks.onAgentStart({ agentId: 'planner', taskId: 't-aaaaaaaaaaaaaaaa', stage: 'plan' });
    hooks.onHandoff({ from: 'planner', to: 'repair', taskId: 't-aaaaaaaaaaaaaaaa' });
    hooks.onAgentEnd({
      agentId: 'planner',
      taskId: 't-aaaaaaaaaaaaaaaa',
      status: 'succeeded',
      durationMs: 42,
    });

    // Recovery sequence (F82)
    for (const type of [
      'checkpoint.written',
      'recovery.started',
      'recovery.interrupted_detected',
      'task.skipped_on_resume',
      'recovery.completed',
    ] as const) {
      await bus.emit({
        runId,
        type,
        status: 'info',
        data: { fromSeq: 1 },
      });
    }

    await logger.flush();

    const validation = validateLogFile(jsonlPath);
    expect(validation.valid).toBe(true);

    // Rotation should have produced night-shift.1.log
    expect(existsSync(join(dir, 'night-shift.log'))).toBe(true);
    expect(existsSync(join(dir, 'night-shift.1.log'))).toBe(true);

    const logFiles = readdirSync(dir)
      .filter((f) => f.startsWith('night-shift') && f.endsWith('.log'))
      .sort();
    const combinedHuman = logFiles.map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');
    expect(combinedHuman).toContain(`[run ${runId}]`);
    expect(combinedHuman).toContain('[agent=planner]');
    expect(combinedHuman).toContain('recovery.started');
    expect(combinedHuman).toContain('recovery.completed');
  });

  it('F81: redacts all secret patterns & exact env tokens and hooks caught errors via reportError', async () => {
    const envToken = 'my-custom-exact-secret-9999';
    const redactor = new Redactor({ env: { GITHUB_TOKEN: envToken } });

    const sample = [
      `exact=${envToken}`,
      'ghp=ghp_1234567890abcdefghijklmnop',
      'pat=github_pat_1234567890_abcdefghijklmno',
      'sonar=squ_1234567890abcdefghijklmnop',
      'openai=sk-1234567890abcdefghijklmnop',
      'auth=Bearer supersecrettokenvalue',
    ].join(' ');

    const { text, count } = redactor.redactWithCount(sample);
    expect(count).toBeGreaterThanOrEqual(6);
    expect(text).not.toContain(envToken);
    expect(text).not.toContain('ghp_');
    expect(text).not.toContain('github_pat_');
    expect(text).not.toContain('squ_');
    expect(text).not.toContain('sk-');
    expect(text).not.toContain('supersecrettokenvalue');

    const dir = createTempDir('ng-log-err-');
    const jsonlPath = join(dir, 'nightguard.jsonl');
    const logger = createRunLogger({
      runId: 'ng-20261222-013005-a1b2c3',
      component: 'integrations/github',
      filePath: jsonlPath,
      redactor,
    });

    const hookedErrors: string[] = [];
    setReportErrorHook((ngErr) => {
      hookedErrors.push(ngErr.code);
    });

    const errWithSecret = makeError(
      'GITHUB_AUTH_FAILED',
      'Failed auth with ghp_1234567890abcdefghijklmnop',
      'integrations/github',
      'getRepository',
      { runId: 'ng-20261222-013005-a1b2c3', details: { header: 'Bearer secret123456' } },
    );

    reportError(errWithSecret, logger);
    await logger.flush();

    expect(hookedErrors).toEqual(['GITHUB_AUTH_FAILED']);
    const raw = readFileSync(jsonlPath, 'utf8');
    expect(raw).not.toContain('ghp_1234567890');
    expect(raw).not.toContain('secret123456');
    expect(raw).toContain('[REDACTED]');
    expect(validateLogFile(jsonlPath).valid).toBe(true);
  });

  it('does not redact words that only contain a token prefix', () => {
    const text = 'const css = "disk-usage-indicator-wrapper-element"; // task-abcdefghijklmnopqrstuvwx';
    expect(new Redactor({ env: {} }).redact(text)).toBe(text);
    expect(new Redactor({ env: {} }).redact(`key=sk-${'a'.repeat(24)}`)).toBe('key=[REDACTED]');
  });
});
