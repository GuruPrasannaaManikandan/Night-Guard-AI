import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { AgentId, EventBus, EventType, ExecutionEvent, RunId, WorkItemId } from '../contracts/index.js';
import { formatEventHuman } from './humanFormat.js';
import { reportError, type Logger } from './Logger.js';
import { defaultRedactor, type Redactor } from './Redactor.js';

export interface EventLogSinkOptions {
  runId: RunId;
  runDir: string;
  logger: Logger;
  maxLogFileMB?: number;
  maxLogFileBytes?: number;
  redactor?: Redactor;
}

export interface OmegaHookCallbacks {
  onAgentStart(info: { agentId: AgentId; taskId?: WorkItemId; stage?: string }): void;
  onAgentEnd(info: {
    agentId: AgentId;
    taskId?: WorkItemId;
    status: 'succeeded' | 'failed';
    durationMs?: number;
  }): void;
  onHandoff(info: { from: AgentId; to: AgentId; taskId: WorkItemId; outputRef?: string }): void;
}

const DEFAULT_MAX_LOG_MB = 50;

export class EventLogSink {
  private readonly runId: RunId;
  private readonly runDir: string;
  private readonly humanLogPath: string;
  private readonly logger: Logger;
  private readonly maxLogFileBytes: number;
  private readonly redactor: Redactor;
  private unsubscribe?: () => void;
  private rotationFailed = false;

  constructor(options: EventLogSinkOptions) {
    if (!options.runId || options.runId.trim().length === 0) {
      throw new Error('EventLogSink requires a non-empty runId.');
    }
    this.runId = options.runId;
    this.runDir = options.runDir;
    this.humanLogPath = join(this.runDir, 'night-shift.log');
    this.logger = options.logger;
    this.maxLogFileBytes =
      options.maxLogFileBytes ?? (options.maxLogFileMB ?? DEFAULT_MAX_LOG_MB) * 1024 * 1024;
    this.redactor = options.redactor ?? defaultRedactor;
    mkdirSync(dirname(this.humanLogPath), { recursive: true });
  }

  getHumanLogPath(): string {
    return this.humanLogPath;
  }

  attach(bus: EventBus): () => void {
    this.unsubscribe = bus.subscribe((event) => {
      this.handleEvent(event);
    });
    return () => this.detach();
  }

  detach(): void {
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = undefined;
    }
  }

  handleEvent(event: ExecutionEvent): void {
    const redactedEvent: ExecutionEvent = {
      ...event,
      data: this.redactor.redactObject(event.data ?? {}),
      error: event.error ? this.redactor.redactObject(event.error) : undefined,
    };

    const isError =
      Boolean(redactedEvent.error) ||
      redactedEvent.status === 'failed' ||
      redactedEvent.type.endsWith('.failed');

    const msg = this.summarizeEvent(redactedEvent);
    const meta = {
      taskId: redactedEvent.taskId,
      agentId: redactedEvent.agentId,
      event: redactedEvent.type,
      status: redactedEvent.status,
      durationMs: redactedEvent.durationMs,
      error: redactedEvent.error,
    };

    if (isError) {
      this.logger.error(msg, meta);
    } else {
      this.logger.info(msg, meta);
    }

    this.appendHumanLine(formatEventHuman(redactedEvent, this.redactor));
  }

  /**
   * Creates Omega lifecycle hook adapters (F80) that record agent start, end, and handoff.
   */
  createOmegaHooks(): OmegaHookCallbacks {
    return {
      onAgentStart: ({ agentId, taskId, stage }) => {
        this.recordSyntheticEvent('agent.status_changed', {
          agentId,
          taskId,
          status: 'started',
          data: { agentId, to: 'running', ...(stage ? { stage } : {}) },
        });
      },
      onAgentEnd: ({ agentId, taskId, status, durationMs }) => {
        const type: EventType = status === 'failed' ? 'agent.failed' : 'agent.status_changed';
        this.recordSyntheticEvent(type, {
          agentId,
          taskId,
          status,
          durationMs,
          data: { agentId, to: status === 'failed' ? 'failed' : 'idle' },
        });
      },
      onHandoff: ({ from, to, taskId, outputRef }) => {
        this.recordSyntheticEvent('task.handoff', {
          agentId: from,
          taskId,
          status: 'info',
          data: { from, to, ...(outputRef ? { outputRef } : {}) },
        });
      },
    };
  }

  private recordSyntheticEvent(
    type: EventType,
    fields: {
      agentId?: AgentId;
      taskId?: WorkItemId;
      status?: ExecutionEvent['status'];
      durationMs?: number;
      data: Record<string, unknown>;
    },
  ): void {
    const synthetic: ExecutionEvent = {
      eventId: `hook-${Date.now()}`,
      seq: 0,
      ts: new Date().toISOString(),
      runId: this.runId,
      type,
      agentId: fields.agentId,
      taskId: fields.taskId,
      status: fields.status,
      durationMs: fields.durationMs,
      data: fields.data,
    };
    this.handleEvent(synthetic);
  }

  private summarizeEvent(event: ExecutionEvent): string {
    const parts: string[] = [event.type];
    for (const [k, v] of Object.entries(event.data ?? {})) {
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        parts.push(`${k}=${String(v)}`);
      }
    }
    return this.redactor.redact(parts.join(' '));
  }

  private appendHumanLine(line: string): void {
    const payload = `${line}\n`;
    this.rotateIfNeeded(Buffer.byteLength(payload, 'utf8'));
    appendFileSync(this.humanLogPath, payload, 'utf8');
  }

  private rotateIfNeeded(incomingBytes: number): void {
    if (!existsSync(this.humanLogPath)) {
      return;
    }
    const currentSize = statSync(this.humanLogPath).size;
    if (currentSize + incomingBytes <= this.maxLogFileBytes) {
      return;
    }

    let n = 1;
    while (existsSync(join(this.runDir, `night-shift.${n}.log`))) {
      n += 1;
    }
    try {
      renameSync(this.humanLogPath, join(this.runDir, `night-shift.${n}.log`));
    } catch (e) {
      // Another process has the file open (Windows): keep appending to it. Said once, not at every line.
      if (!this.rotationFailed)
        reportError(e, this.logger, { component: 'logging/EventLogSink', operation: 'rotate' });
      this.rotationFailed = true;
    }
  }
}
