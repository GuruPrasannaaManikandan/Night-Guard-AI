import type { ExecutionEvent, LogRecord } from '../contracts/index.js';
import { defaultRedactor } from './Redactor.js';
import type { Redactor } from './Redactor.js';

function formatKvPairs(data: Record<string, unknown>, redactor: Redactor): string {
  const parts: string[] = [];
  for (const [key, val] of Object.entries(data)) {
    if (val === undefined || val === null) continue;
    if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
      parts.push(`${key}=${redactor.redact(String(val))}`);
    } else if (Array.isArray(val)) {
      parts.push(`${key}=[${val.length}]`);
    }
  }
  return parts.join(' ');
}

export function formatEventHuman(event: ExecutionEvent, redactor: Redactor = defaultRedactor): string {
  const level = event.error || event.status === 'failed' || event.type.endsWith('.failed') ? 'ERROR' : 'INFO';
  const segments: string[] = [event.ts, `[${level}]`, `[run ${event.runId}]`];

  if (event.agentId) {
    segments.push(`[agent=${event.agentId}]`);
  }
  if (event.taskId) {
    segments.push(`[task=${event.taskId}]`);
  }

  segments.push(event.type);

  const kv = formatKvPairs(event.data ?? {}, redactor);
  if (kv) {
    segments.push(kv);
  }
  if (event.durationMs !== undefined) {
    segments.push(`durationMs=${event.durationMs}`);
  }
  if (event.error) {
    segments.push(`code=${event.error.code}`);
    segments.push(`error=${JSON.stringify(redactor.redact(event.error.message))}`);
  }

  return redactor.redact(segments.join(' '));
}

export function formatLogRecordHuman(record: LogRecord, redactor: Redactor = defaultRedactor): string {
  const level = record.level.toUpperCase();
  const segments: string[] = [record.ts, `[${level}]`];

  if (record.runId) {
    segments.push(`[run ${record.runId}]`);
  }
  if (record.agentId) {
    segments.push(`[agent=${record.agentId}]`);
  }
  if (record.taskId) {
    segments.push(`[task=${record.taskId}]`);
  }
  if (record.component) {
    segments.push(`[${record.component}]`);
  }
  if (record.event) {
    segments.push(record.event);
  }
  if (record.msg) {
    segments.push(redactor.redact(record.msg));
  }
  if (record.error) {
    segments.push(`code=${record.error.code}`);
    segments.push(`error=${JSON.stringify(redactor.redact(record.error.message))}`);
  }

  return redactor.redact(segments.join(' '));
}
