import type { TestResult } from '../contracts/verification.js';
import type { CheckContext } from './BuildVerifier.js';
import { parseCommand, type CommandRunner } from './CommandRunner.js';
import { testId, toTestRunResult, type TestRunResult } from './testOutput.js';

/** F55 */
export class TestVerifier {
  constructor(
    private readonly runner: CommandRunner,
    private readonly junitPath?: string,
  ) {}

  async run(command: string, ctx: CheckContext, id = 'test', signal?: AbortSignal): Promise<TestRunResult> {
    const r = await this.runner.run(
      { id, argv: parseCommand(command), cwd: ctx.cwd, timeoutSec: ctx.timeoutSec, logDir: ctx.logDir },
      signal,
    );
    const junit = this.junitPath
      ? this.junitPath.match(/^([a-zA-Z]:)?[\\/]/)
        ? this.junitPath
        : `${ctx.cwd}/${this.junitPath}`
      : undefined;
    return toTestRunResult(`${ctx.executionId}:${id}`, r, junit);
  }

  async verify(command: string | undefined, ctx: CheckContext, signal?: AbortSignal): Promise<TestResult> {
    if (!command)
      return {
        status: 'unavailable',
        reason: 'no test command configured or detected',
        revision: ctx.revision,
      };
    const run = await this.run(command, ctx, 'test', signal);
    return toTestResult(run, ctx.revision);
  }
}

export function toTestResult(run: TestRunResult, revision: string): TestResult {
  const cmd = run.command!;
  const failingTests = run.tests.filter((t) => t.status === 'failed').map(testId);
  const base = { command: cmd, summary: run.summary, failingTests, revision };
  if (cmd.timedOut) return { ...base, status: 'timed_out', reason: 'test command timed out' };
  if (run.runnerStatus === 'crashed')
    return { ...base, status: 'failed', reason: `test runner crashed (exit ${cmd.exitCode ?? cmd.signal})` };
  if (cmd.exitCode !== 0 || failingTests.length || (run.summary?.failed ?? 0) > 0)
    return { ...base, status: 'failed', reason: 'tests failed' };
  return { ...base, status: 'passed' };
}
