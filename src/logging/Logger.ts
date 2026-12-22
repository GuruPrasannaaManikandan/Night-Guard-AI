import { mkdirSync, createWriteStream } from 'node:fs';
import { dirname } from 'node:path';
import type { Writable } from 'node:stream';
import pino from 'pino';
import type { DestinationStream, Logger as PinoLogger } from 'pino';
import type {
  AgentId,
  EventType,
  LogRecord,
  NightGuardError,
  RunId,
  WorkItemId,
} from '../contracts/index.js';
import { isNightGuardError, makeError } from '../core/errors.js';
import { defaultRedactor } from './Redactor.js';
import type { Redactor } from './Redactor.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LoggerOptions {
  component: string;
  runId?: RunId;
  requireRunId?: boolean;
  taskId?: WorkItemId;
  agentId?: AgentId;
  level?: LogLevel;
  filePath?: string;
  destination?: Writable | DestinationStream;
  redactor?: Redactor;
}

export interface LogMeta {
  taskId?: WorkItemId;
  agentId?: AgentId;
  event?: EventType;
  operation?: string;
  status?: string;
  durationMs?: number;
  error?: NightGuardError;
}

export type ReportErrorHook = (error: NightGuardError, context?: Record<string, unknown>) => void;

let reportErrorHook: ReportErrorHook | null = null;

export function setReportErrorHook(hook: ReportErrorHook | null): void {
  reportErrorHook = hook;
}

const LEVEL_TO_LABEL: Record<number, LogLevel> = {
  10: 'debug',
  20: 'debug',
  30: 'info',
  40: 'warn',
  50: 'error',
  60: 'error',
};

function createPinoInstance(level: LogLevel, destination: Writable | DestinationStream): PinoLogger {
  return pino(
    {
      level,
      base: null,
      timestamp: false,
      messageKey: 'msg',
      formatters: {
        level(_label, num) {
          return { level: LEVEL_TO_LABEL[num] ?? 'info' };
        },
      },
    },
    destination,
  );
}

export class Logger {
  private readonly pinoLogger: PinoLogger;
  private readonly component: string;
  private readonly runId?: RunId;
  private readonly taskId?: WorkItemId;
  private readonly agentId?: AgentId;
  private readonly redactor: Redactor;
  private readonly ownedStream?: Writable;

  constructor(options: LoggerOptions, existingPino?: PinoLogger) {
    if (options.requireRunId && (!options.runId || options.runId.trim().length === 0)) {
      throw new Error('Run-scoped Logger requires a non-empty runId at construction.');
    }

    this.component = options.component;
    this.runId = options.runId;
    this.taskId = options.taskId;
    this.agentId = options.agentId;
    this.redactor = options.redactor ?? defaultRedactor;

    if (existingPino) {
      this.pinoLogger = existingPino;
      return;
    }

    let dest: Writable | DestinationStream;
    if (options.destination) {
      dest = options.destination;
    } else if (options.filePath) {
      mkdirSync(dirname(options.filePath), { recursive: true });
      const stream = createWriteStream(options.filePath, { flags: 'a', encoding: 'utf8' });
      this.ownedStream = stream;
      dest = stream;
    } else {
      dest = pino.destination({ sync: true });
    }

    this.pinoLogger = createPinoInstance(options.level ?? 'info', dest);
  }

  child(bindings: { component?: string; runId?: RunId; taskId?: WorkItemId; agentId?: AgentId }): Logger {
    return new Logger(
      {
        component: bindings.component ?? this.component,
        runId: bindings.runId ?? this.runId,
        taskId: bindings.taskId ?? this.taskId,
        agentId: bindings.agentId ?? this.agentId,
        redactor: this.redactor,
      },
      this.pinoLogger.child({}),
    );
  }

  private buildRecord(level: LogLevel, msg: string, meta?: LogMeta): LogRecord {
    const record: LogRecord = {
      ts: new Date().toISOString(),
      level,
      component: this.component,
      msg: this.redactor.redact(msg),
    };

    if (this.runId) record.runId = this.runId;
    const taskId = meta?.taskId ?? this.taskId;
    if (taskId) record.taskId = taskId;
    const agentId = meta?.agentId ?? this.agentId;
    if (agentId) record.agentId = agentId;
    if (meta?.event) record.event = meta.event;
    if (meta?.operation) record.operation = meta.operation;
    if (meta?.status) record.status = meta.status;
    if (meta?.durationMs !== undefined) record.durationMs = meta.durationMs;
    if (meta?.error) {
      record.error = this.redactor.redactObject(meta.error);
    }

    return record;
  }

  private write(level: LogLevel, msg: string, meta?: LogMeta): LogRecord {
    const record = this.buildRecord(level, msg, meta);
    const { msg: message, level: _lvl, ...fields } = record;
    this.pinoLogger[level](fields, message);
    return record;
  }

  debug(msg: string, meta?: LogMeta): LogRecord {
    return this.write('debug', msg, meta);
  }

  info(msg: string, meta?: LogMeta): LogRecord {
    return this.write('info', msg, meta);
  }

  warn(msg: string, meta?: LogMeta): LogRecord {
    return this.write('warn', msg, meta);
  }

  error(msg: string, meta?: LogMeta): LogRecord {
    return this.write('error', msg, meta);
  }

  logError(
    err: NightGuardError | unknown,
    context?: { component?: string; operation?: string; taskId?: WorkItemId; agentId?: AgentId },
  ): LogRecord {
    const ngErr = normalizeToNightGuardError(err, {
      component: context?.component ?? this.component,
      operation: context?.operation ?? 'unknown',
      runId: this.runId,
      taskId: context?.taskId ?? this.taskId,
      redactor: this.redactor,
    });
    return this.write('error', ngErr.message, {
      taskId: ngErr.taskId ?? context?.taskId,
      agentId: context?.agentId,
      operation: ngErr.operation,
      status: 'failed',
      error: ngErr,
    });
  }

  async flush(): Promise<void> {
    if (this.ownedStream) {
      await new Promise<void>((resolve, reject) => {
        this.ownedStream!.end((err?: Error | null) => {
          if (err) reject(err);
          else resolve();
        });
      });
    }
  }
}

export function createRunLogger(options: Omit<LoggerOptions, 'requireRunId'> & { runId: RunId }): Logger {
  return new Logger({ ...options, requireRunId: true });
}

export function normalizeToNightGuardError(
  err: unknown,
  ctx: {
    component: string;
    operation: string;
    runId?: RunId;
    taskId?: WorkItemId;
    redactor?: Redactor;
  },
): NightGuardError {
  const redactor = ctx.redactor ?? defaultRedactor;
  const taskIdOnly = ctx.taskId?.startsWith('t-') ? ctx.taskId : undefined;
  if (isNightGuardError(err)) {
    return redactor.redactObject({
      ...err,
      runId: err.runId ?? ctx.runId,
      taskId: err.taskId ?? taskIdOnly,
    });
  }

  const rawMessage = err instanceof Error ? err.message : String(err);
  const cause = err instanceof Error ? { name: err.name, message: redactor.redact(err.message) } : undefined;

  return makeError('AGENT_RUN_FAILED', redactor.redact(rawMessage), ctx.component, ctx.operation, {
    retryable: false,
    ...(ctx.runId ? { runId: ctx.runId } : {}),
    ...(taskIdOnly ? { taskId: taskIdOnly } : {}),
    ...(cause ? { cause } : {}),
  });
}

/**
 * Every catch block that does not rethrow MUST call reportError(err)
 * so errors are never silently swallowed and tests can detect caught errors.
 */
export function reportError(
  err: unknown,
  logger?: Logger,
  context?: {
    component?: string;
    operation?: string;
    runId?: RunId;
    taskId?: WorkItemId;
    details?: Record<string, unknown>;
  },
): NightGuardError {
  const ngErr = normalizeToNightGuardError(err, {
    component: context?.component ?? 'nightguard',
    operation: context?.operation ?? 'catch',
    runId: context?.runId,
    taskId: context?.taskId,
  });

  if (context?.details) {
    ngErr.details = defaultRedactor.redactObject({
      ...(ngErr.details ?? {}),
      ...context.details,
    });
  }

  if (logger) {
    logger.logError(ngErr, {
      component: context?.component,
      operation: context?.operation,
      taskId: context?.taskId,
    });
  }

  if (reportErrorHook) {
    reportErrorHook(ngErr, context?.details);
  }

  return ngErr;
}
