import { closeSync, existsSync, openSync, readFileSync, readSync, statSync, watch } from 'node:fs';
import { join } from 'node:path';
import type { ExecutionEvent, LogRecord } from '../../contracts/index.js';
import { formatEventHuman, formatLogRecordHuman } from '../../logging/humanFormat.js';
import { reportError } from '../../logging/Logger.js';
import type { LogLevel } from '../../logging/Logger.js';
import { defaultCliIo } from '../deps.js';
import type { CliDeps } from '../deps.js';
import { EXIT_NOT_FOUND, EXIT_OK, EXIT_SIGINT, EXIT_USAGE } from '../exitCodes.js';
import type { ExitCode } from '../exitCodes.js';
import { resolveRunId, resolveRunsDir } from '../runLocator.js';

export interface LogsCommandOptions {
  runId?: string;
  follow?: boolean;
  level?: string;
  task?: string;
  agent?: string;
  since?: string;
  json?: boolean;
  runsDir?: string;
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

/** Reads only the byte range `[offset, endOffset)` from `filePath` via fd without loading the full file. */
function readRangeIncremental(filePath: string, offset: number, length: number): string {
  const buf = Buffer.allocUnsafe(length);
  const fd = openSync(filePath, 'r');
  try {
    let totalRead = 0;
    while (totalRead < length) {
      const n = readSync(fd, buf, totalRead, length - totalRead, offset + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
    return buf.subarray(0, totalRead).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

export async function runLogsCommand(options: LogsCommandOptions, deps: CliDeps = {}): Promise<ExitCode> {
  const cwd = deps.cwd ?? process.cwd();
  const env = deps.env ?? process.env;
  const io = deps.io ?? defaultCliIo;
  const runsDir = resolveRunsDir(cwd, options.runsDir, env['NIGHTGUARD_RUNS_DIR']);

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

  const initialContent = readFileSync(targetPath, 'utf8');
  emitChunk(initialContent);

  if (!options.follow) {
    return EXIT_OK;
  }

  let offset = statSync(targetPath).size;

  return await new Promise<ExitCode>((resolvePromise) => {
    const watcher = watch(targetPath, () => {
      try {
        const size = statSync(targetPath).size;
        if (size <= offset) return;
        const delta = readRangeIncremental(targetPath, offset, size - offset);
        offset = size;
        emitChunk(delta);
      } catch (e) {
        reportError(e, undefined, {
          component: 'cli/logs',
          operation: 'followWatch',
          details: { targetPath },
        });
      }
    });

    process.once('SIGINT', () => {
      watcher.close();
      resolvePromise(EXIT_SIGINT);
    });
  });
}
