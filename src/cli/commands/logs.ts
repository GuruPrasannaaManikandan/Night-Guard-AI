import { closeSync, existsSync, openSync, readSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { ExecutionEvent, LogRecord } from '../../contracts/index.js';
import { formatEventHuman, formatLogRecordHuman } from '../../logging/humanFormat.js';
import { reportError, type LogLevel } from '../../logging/Logger.js';
import { type CliDeps } from '../deps.js';
import { EXIT_NOT_FOUND, EXIT_OK, EXIT_SIGINT, EXIT_USAGE, type ExitCode } from '../exitCodes.js';
import { resolveRunId } from '../runLocator.js';
import { commandEnv, runsDirOf } from '../shared.js';

export interface LogsCommandOptions {
  runId?: string;
  follow?: boolean;
  level?: string;
  task?: string;
  agent?: string;
  since?: string;
  json?: boolean;
  runsDir?: string;
  configPath?: string;
}

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

function parseLogLevel(raw?: string): LogLevel | null {
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (lower === 'debug' || lower === 'info' || lower === 'warn' || lower === 'error') {
    return lower;
  }
  return null;
}

interface ParsedEntry {
  rawLine: string;
  ts?: string;
  level: LogLevel;
  taskId?: string;
  agentId?: string;
  structured?: LogRecord | ExecutionEvent;
}

function parseEntryLine(line: string): ParsedEntry {
  const trimmed = line.trim();
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as Partial<LogRecord & ExecutionEvent>;
      const level: LogLevel =
        obj.level && obj.level in LEVEL_RANK
          ? obj.level
          : obj.error || obj.status === 'failed'
            ? 'error'
            : 'info';
      return {
        rawLine: trimmed,
        ts: obj.ts,
        level,
        taskId: obj.taskId,
        agentId: obj.agentId,
        structured: obj as LogRecord | ExecutionEvent,
      };
    } catch (e) {
      reportError(e, undefined, { component: 'cli/logs', operation: 'parseEntryLine' });
    }
  }

  // Parse human format: 2026-12-22T01:30:05.123Z [INFO] [run ng-...] [agent=planner] [task=t-...] ...
  const tsMatch = trimmed.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)/);
  const lvlMatch = trimmed.match(/\[(DEBUG|INFO|WARN|ERROR)\]/i);
  const agentMatch = trimmed.match(/\[agent=([^\]]+)\]/);
  const taskMatch = trimmed.match(/\[task=([^\]]+)\]/);
  const level = (lvlMatch?.[1]?.toLowerCase() as LogLevel | undefined) ?? 'info';

  return {
    rawLine: trimmed,
    ts: tsMatch?.[1],
    level,
    taskId: taskMatch?.[1],
    agentId: agentMatch?.[1],
  };
}

function matchesFilters(
  entry: ParsedEntry,
  filters: {
    minLevel?: LogLevel;
    task?: string;
    agent?: string;
    sinceMs?: number;
  },
): boolean {
  if (filters.minLevel && LEVEL_RANK[entry.level] < LEVEL_RANK[filters.minLevel]) {
    return false;
  }
  if (filters.task && entry.taskId !== filters.task) {
    return false;
  }
  if (filters.agent && entry.agentId !== filters.agent) {
    return false;
  }
  if (filters.sinceMs !== undefined && entry.ts) {
    const entryMs = Date.parse(entry.ts);
    if (!Number.isNaN(entryMs) && entryMs < filters.sinceMs) {
      return false;
    }
  }
  return true;
}

function formatOutputLine(entry: ParsedEntry, jsonMode: boolean): string {
  if (jsonMode) {
    if (entry.structured) {
      return JSON.stringify(entry.structured);
    }
    return JSON.stringify({
      ts: entry.ts ?? new Date().toISOString(),
      level: entry.level,
      ...(entry.taskId ? { taskId: entry.taskId } : {}),
      ...(entry.agentId ? { agentId: entry.agentId } : {}),
      msg: entry.rawLine,
    });
  }

  if (entry.structured) {
    if ('type' in entry.structured && 'eventId' in entry.structured) {
      return formatEventHuman(entry.structured as ExecutionEvent);
    }
    if ('msg' in entry.structured && 'component' in entry.structured) {
      return formatLogRecordHuman(entry.structured as LogRecord);
    }
  }
  return entry.rawLine;
}

export async function runLogsCommand(options: LogsCommandOptions, deps: CliDeps = {}): Promise<ExitCode> {
  const c = commandEnv(deps);
  const { io } = c;
  const runsDir = runsDirOf(c, options);

  let minLevel: LogLevel | undefined;
  if (options.level) {
    const parsed = parseLogLevel(options.level);
    if (!parsed) {
      io.stderr(`Invalid --level "${options.level}". Expected one of: debug, info, warn, error.`);
      return EXIT_USAGE;
    }
    minLevel = parsed;
  }

  let sinceMs: number | undefined;
  if (options.since) {
    const parsedMs = Date.parse(options.since);
    if (Number.isNaN(parsedMs)) {
      io.stderr(`Invalid --since timestamp "${options.since}". Expected ISO-8601 date string.`);
      return EXIT_USAGE;
    }
    sinceMs = parsedMs;
  }

  const runIdRes = resolveRunId(runsDir, options.runId);
  if (!runIdRes.ok) {
    io.stderr(`[${runIdRes.error.code}] ${runIdRes.error.message}`);
    return EXIT_NOT_FOUND;
  }

  const runDir = join(runsDir, runIdRes.value);
  const humanPath = join(runDir, 'night-shift.log');
  const jsonlPath = join(runDir, 'nightguard.jsonl');
  const eventsPath = join(runDir, 'events.jsonl');

  let targetPath: string;
  if (options.json) {
    if (existsSync(eventsPath)) targetPath = eventsPath;
    else if (existsSync(jsonlPath)) targetPath = jsonlPath;
    else if (existsSync(humanPath)) targetPath = humanPath;
    else targetPath = eventsPath;
  } else {
    if (existsSync(humanPath)) targetPath = humanPath;
    else if (existsSync(jsonlPath)) targetPath = jsonlPath;
    else if (existsSync(eventsPath)) targetPath = eventsPath;
    else targetPath = humanPath;
  }

  if (!existsSync(targetPath)) {
    io.stderr(`Log file not found: ${targetPath}`);
    return EXIT_NOT_FOUND;
  }

  const filters = {
    minLevel,
    task: options.task,
    agent: options.agent,
    sinceMs,
  };

  const emitChunk = (text: string): void => {
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const entry = parseEntryLine(line);
      if (matchesFilters(entry, filters)) {
        io.stdout(formatOutputLine(entry, Boolean(options.json)));
      }
    }
  };

  const initial = readFileSync(targetPath);
  // A line that is still being written is shown once it is complete.
  let offset = options.follow ? initial.lastIndexOf(10) + 1 : initial.length;
  emitChunk(initial.subarray(0, offset).toString('utf8'));
  if (!options.follow) return EXIT_OK;

  let interrupted = false;
  process.once('SIGINT', () => (interrupted = true));
  while (!interrupted) {
    await new Promise((r) => setTimeout(r, 300));
    try {
      const { size } = statSync(targetPath);
      if (size < offset) offset = 0; // the log was rotated
      if (size === offset) continue;
      const added = Buffer.alloc(size - offset);
      const fd = openSync(targetPath, 'r');
      try {
        readSync(fd, added, 0, added.length, offset);
      } finally {
        closeSync(fd);
      }
      const complete = added.lastIndexOf(10) + 1;
      emitChunk(added.subarray(0, complete).toString('utf8'));
      offset += complete;
    } catch (e) {
      // Between the rename and the first line of the new file there is no log; anything else is worth a line.
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
        reportError(e, undefined, { component: 'cli/logs', operation: 'follow', details: { targetPath } });
    }
  }
  return EXIT_SIGINT;
}
