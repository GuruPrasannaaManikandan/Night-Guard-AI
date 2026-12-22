import { promises as fs } from 'node:fs';
import type { CommandResult } from '../contracts/verification.js';

export interface TestCaseResult {
  suite: string;
  name: string;
  status: 'passed' | 'failed' | 'skipped';
  errorMessage?: string;
}
export interface TestRunResult {
  executionId: string;
  tests: TestCaseResult[];
  runnerStatus: 'ok' | 'crashed' | 'no_output';
  summary?: { passed: number; failed: number; skipped: number };
  command?: CommandResult;
}
export const testId = (t: Pick<TestCaseResult, 'suite' | 'name'>) => `${t.suite}::${t.name}`;

const decode = (s: string) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
const attr = (tag: string, name: string) => {
  const m = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
  return m ? decode(m[1]!) : undefined;
};

/** Minimal JUnit XML parser (testsuite/testcase/failure|error|skipped). */
export function parseJUnit(xml: string): TestCaseResult[] {
  const out: TestCaseResult[] = [];
  const re = /<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    const head = m[1]!,
      body = m[3] ?? '';
    const before = xml.lastIndexOf('<testsuite ', m.index);
    const suiteTag = before >= 0 ? xml.slice(before, xml.indexOf('>', before)) : '';
    const suite = attr(head, 'classname') ?? attr(suiteTag, 'name') ?? '';
    const name = attr(head, 'name') ?? '';
    const fail = /<(failure|error)\b([^>]*)/.exec(body);
    if (fail) out.push({ suite, name, status: 'failed', errorMessage: attr(fail[2]!, 'message') });
    else if (/<skipped\b/.test(body)) out.push({ suite, name, status: 'skipped' });
    else out.push({ suite, name, status: 'passed' });
  }
  return out;
}

/** Summary from vitest / jest / node:test output when no JUnit report is configured. */
export function parseSummaryLine(
  text: string,
): { passed: number; failed: number; skipped: number } | undefined {
  // eslint-disable-next-line no-control-regex -- strips ANSI colour codes from runner output
  const clean = text.replace(/\x1b\[[0-9;]*m/g, '');
  const vitest = /Tests\s+(.*)\((\d+)\)/.exec(clean) ?? /Tests:\s+(.*?)(\d+) total/.exec(clean);
  if (!vitest) {
    const node = (name: string) => new RegExp(`^(?:#|ℹ) ${name} (\\d+)$`, 'm').exec(clean)?.[1];
    const [passed, failed] = [node('pass'), node('fail')];
    if (passed === undefined || failed === undefined) return undefined;
    return { passed: +passed, failed: +failed, skipped: +(node('skipped') ?? 0) + +(node('todo') ?? 0) };
  }
  const line = vitest[1]!;
  const n = (re: RegExp) => Number(re.exec(line)?.[1] ?? 0);
  return {
    passed: n(/(\d+) passed/),
    failed: n(/(\d+) failed/),
    skipped: n(/(\d+) (?:skipped|todo|pending)/),
  };
}

/** F24 — CommandResult (+ optional JUnit path) → TestRunResult. Missing output is never "all passed". */
export async function toTestRunResult(
  executionId: string,
  cmd: CommandResult,
  junitPath?: string,
): Promise<TestRunResult> {
  let tests: TestCaseResult[] = [];
  if (junitPath) {
    const xml = await fs.readFile(junitPath, 'utf8').catch(() => '');
    tests = parseJUnit(xml);
  }
  const stdout = await fs.readFile(cmd.stdoutPath, 'utf8').catch(() => '');
  const summary = tests.length
    ? {
        passed: tests.filter((t) => t.status === 'passed').length,
        failed: tests.filter((t) => t.status === 'failed').length,
        skipped: tests.filter((t) => t.status === 'skipped').length,
      }
    : parseSummaryLine(stdout);
  let runnerStatus: TestRunResult['runnerStatus'] = 'ok';
  if (cmd.timedOut || cmd.signal || cmd.exitCode === null) runnerStatus = 'crashed';
  else if (!tests.length && !summary) runnerStatus = cmd.exitCode === 0 ? 'no_output' : 'crashed';
  else if (cmd.exitCode !== 0 && summary && summary.failed === 0) runnerStatus = 'crashed'; // non-zero exit with no failures
  return { executionId, tests, runnerStatus, summary, command: cmd };
}
