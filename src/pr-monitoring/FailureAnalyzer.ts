import type { CheckResult, FailureAnalysis } from '../contracts/index.js';
import type { GitHubAdapter } from '../integrations/github/GitHubAdapter.js';
import { defaultRedactor } from '../logging/Redactor.js';
import type { Redactor } from '../logging/Redactor.js';

const MAX_EXCERPT_LINES = 200;

export function extractFailingStepAndExcerpt(
  rawLog: string,
  maxLines: number = MAX_EXCERPT_LINES,
): { failingStep?: string; logExcerpt: string } {
  const lines = rawLog.split(/\r?\n/);
  let currentStep: string | undefined;
  let failingStep: string | undefined;

  for (const line of lines) {
    // Strip optional GitHub Actions ISO timestamp prefix
    const stripped = line.replace(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s+/, '');

    const groupMatch = stripped.match(/^##\[group\](.+)$/);
    if (groupMatch?.[1]) {
      const groupName = groupMatch[1].trim();
      if (groupName.length > 0) {
        currentStep = groupName;
      }
    }

    if (
      /^##\[error\]/i.test(stripped) ||
      /Process completed with exit code [1-9]/i.test(stripped) ||
      /\bFAIL\b/.test(stripped)
    ) {
      if (currentStep) {
        failingStep = currentStep;
      }
    }
  }

  const tailLines = lines.slice(-maxLines);
  return {
    ...(failingStep ? { failingStep } : {}),
    logExcerpt: tailLines.join('\n').trim(),
  };
}

export class FailureAnalyzer {
  private readonly github: GitHubAdapter;
  private readonly redactor: Redactor;

  constructor(github: GitHubAdapter, redactor: Redactor = defaultRedactor) {
    this.github = github;
    this.redactor = redactor;
  }

  async analyze(check: CheckResult, context: { sha: string; prNumber?: number }): Promise<FailureAnalysis> {
    const logRes = await this.github.getJobLog(check.checkRunId);
    if (!logRes.ok) {
      return {
        ...(context.prNumber !== undefined ? { prNumber: context.prNumber } : {}),
        sha: context.sha,
        check,
        logExcerpt: '',
        retrieval: 'unavailable',
        reason: this.redactor.redact(logRes.error.message),
      };
    }

    const safeLog = this.redactor.redact(logRes.value);
    const { failingStep, logExcerpt } = extractFailingStepAndExcerpt(safeLog);

    return {
      ...(context.prNumber !== undefined ? { prNumber: context.prNumber } : {}),
      sha: context.sha,
      check,
      ...(failingStep ? { failingStep } : {}),
      logExcerpt,
      retrieval: 'complete',
    };
  }
}
