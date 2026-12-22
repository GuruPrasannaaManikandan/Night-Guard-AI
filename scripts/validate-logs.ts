import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LogRecordSchema } from '../src/contracts/schemas.js';
import { Redactor } from '../src/logging/Redactor.js';

export interface LogValidationIssue {
  line: number;
  reason: string;
}

export interface LogValidationResult {
  valid: boolean;
  totalLines: number;
  issues: LogValidationIssue[];
}

export function validateLogFile(filePath: string, opts?: { requireRunId?: boolean }): LogValidationResult {
  const requireRunId = opts?.requireRunId ?? true;
  if (!existsSync(filePath)) {
    return {
      valid: false,
      totalLines: 0,
      issues: [{ line: 0, reason: `Log file does not exist: ${filePath}` }],
    };
  }

  const raw = readFileSync(filePath, 'utf8');
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const issues: LogValidationIssue[] = [];
  const redactor = new Redactor();

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const line = lines[i]!;

    if (redactor.hasSecretPattern(line)) {
      issues.push({
        line: lineNo,
        reason: 'Potential unredacted secret pattern detected in log line',
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (e) {
      issues.push({
        line: lineNo,
        reason: `Invalid JSON: ${e instanceof Error ? e.message : String(e)}`,
      });
      continue;
    }

    const res = LogRecordSchema.safeParse(parsed);
    if (!res.success) {
      issues.push({
        line: lineNo,
        reason: res.error.issues
          .map((iss) => `${iss.path.map(String).join('.') || '<root>'}: ${iss.message}`)
          .join('; '),
      });
      continue;
    }

    const record = res.data;
    if (requireRunId && (!record.runId || record.runId.trim().length === 0)) {
      issues.push({
        line: lineNo,
        reason: 'Missing required runId in run-scoped log record',
      });
    }

    if (record.event && record.event.startsWith('agent.') && !record.agentId) {
      issues.push({
        line: lineNo,
        reason: `Agent lifecycle event "${record.event}" is missing required agentId`,
      });
    }
  }

  return {
    valid: issues.length === 0,
    totalLines: lines.length,
    issues,
  };
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  const target = process.argv[2];
  if (!target) {
    console.error('Usage: pnpm validate-logs <path/to/nightguard.jsonl>');
    process.exit(2);
  }
  const result = validateLogFile(resolve(target));
  if (result.valid) {
    console.log(`PASS: ${result.totalLines} log line(s) validated in ${target}`);
    process.exit(0);
  } else {
    console.error(`FAIL: ${result.issues.length} issue(s) across ${result.totalLines} line(s):`);
    for (const iss of result.issues) {
      console.error(`  L${iss.line}: ${iss.reason}`);
    }
    process.exit(1);
  }
}
