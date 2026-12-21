import {
  DiagnosisSchema,
  err,
  makeError,
  ok,
  type Diagnosis,
  type FailureAnalysis,
  type Result,
} from '../contracts/index.js';
import { defaultRedactor, type Redactor } from '../logging/Redactor.js';

export interface ExtractedErrorLine {
  lineNumber: number;
  ref: string;
  text: string;
  signature: string;
}

export type LlmDiagnoserFn = (input: {
  analysis: FailureAnalysis;
  extractedErrors: ExtractedErrorLine[];
}) => Promise<Diagnosis>;

const ERROR_PATTERNS: { name: string; regex: RegExp }[] = [
  { name: 'github_error', regex: /##\[error\]\s*(.+)/i },
  { name: 'typescript_error', regex: /error\s+TS\d+:\s*(.+)/i },
  { name: 'assertion_error', regex: /AssertionError[:\s]+(.+)/i },
  { name: 'js_error', regex: /(?:TypeError|ReferenceError|SyntaxError|RangeError|Error):\s*(.+)/ },
  { name: 'test_failure', regex: /^\s*(?:FAIL|✕|×|FAILED)\s+(.+)/ },
  { name: 'exit_code', regex: /Process completed with exit code ([1-9]\d*)/i },
  { name: 'npm_err', regex: /npm\s+(?:ERR!|error)\s+(.+)/i },
];

export function extractErrorSignatures(logExcerpt: string): ExtractedErrorLine[] {
  const lines = logExcerpt.split(/\r?\n/);
  const matches: ExtractedErrorLine[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i] ?? '';
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    for (const { name, regex } of ERROR_PATTERNS) {
      if (regex.test(trimmed)) {
        const lineNumber = i + 1;
        matches.push({
          lineNumber,
          ref: `log:L${lineNumber}`,
          text: trimmed,
          signature: name,
        });
        break;
      }
    }
  }

  return matches;
}

export function validateDiagnosis(diagnosis: unknown): Result<Diagnosis> {
  const parsed = DiagnosisSchema.safeParse(diagnosis);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
      .join('; ');
    return err(
      makeError({
        code: 'AGENT_MESSAGE_INVALID',
        category: 'invalid_input',
        message: `Invalid diagnosis output: ${details}`,
        component: 'pr-monitoring/Diagnoser',
        operation: 'validateDiagnosis',
        retryable: false,
      }),
    );
  }
  return ok(parsed.data);
}

export class Diagnoser {
  private readonly llmDiagnose?: LlmDiagnoserFn;
  private readonly redactor: Redactor;

  constructor(opts?: { llmDiagnose?: LlmDiagnoserFn; redactor?: Redactor }) {
    this.llmDiagnose = opts?.llmDiagnose;
    this.redactor = opts?.redactor ?? defaultRedactor;
  }

  async diagnose(analysis: FailureAnalysis): Promise<Result<Diagnosis>> {
    if (analysis.retrieval !== 'complete' || analysis.logExcerpt.trim().length === 0) {
      return ok({
        observedError: analysis.reason ?? `Job log unavailable for check "${analysis.check.name}"`,
        evidenceRefs: [],
        hypotheses: [],
        confirmedCause: null,
      });
    }

    const extractedErrors = extractErrorSignatures(analysis.logExcerpt);

    if (this.llmDiagnose) {
      try {
        const candidate = await this.llmDiagnose({ analysis, extractedErrors });
        const redactedCandidate = this.redactor.redactObject(candidate);
        return validateDiagnosis(redactedCandidate);
      } catch (e) {
        return err(
          makeError({
            code: 'AGENT_RUN_FAILED',
            category: 'external_service',
            message: `Diagnosis LLM failed: ${this.redactor.redact(e instanceof Error ? e.message : String(e))}`,
            component: 'pr-monitoring/Diagnoser',
            operation: 'diagnose',
            retryable: true,
          }),
        );
      }
    }

    // Deterministic fallback diagnosis from pre-parsed error signatures
    if (extractedErrors.length === 0) {
      const lines = analysis.logExcerpt.split(/\r?\n/).filter((l) => l.trim().length > 0);
      const lastLineIdx = lines.length;
      const lastLine = this.redactor.redact(lines[lines.length - 1] ?? 'Unknown failure');
      return ok({
        observedError: lastLine,
        evidenceRefs: lastLineIdx > 0 ? [`log:L${lastLineIdx}`] : [],
        hypotheses:
          lastLineIdx > 0
            ? [
                {
                  text: `Check "${analysis.check.name}" exited with failure near final output line.`,
                  confidence: 0.3,
                  evidenceRefs: [`log:L${lastLineIdx}`],
                },
              ]
            : [],
        confirmedCause: null,
      });
    }

    const primary = extractedErrors[0]!;
    const evidenceRefs = extractedErrors.slice(0, 10).map((e) => e.ref);
    const hypotheses = extractedErrors.slice(0, 3).map((e, idx) => ({
      text: `${e.signature}: ${this.redactor.redact(e.text)}`,
      confidence: idx === 0 ? 0.7 : 0.4,
      evidenceRefs: [e.ref],
    }));

    return ok({
      observedError: this.redactor.redact(primary.text),
      evidenceRefs,
      hypotheses,
      confirmedCause: null,
    });
  }
}
