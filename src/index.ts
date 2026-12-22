/**
 * Package entry point (`main` / `exports` in package.json → dist/index.js).
 * Shared contracts, orchestration public interface (doc 01 §5), and Agneay's modules (doc 04 §7).
 */
export * from './contracts/index.js';
export * from './orchestration/index.js';
export * from './config/index.js';
export {
  Redactor,
  defaultRedactor,
  redact,
  REDACTED_MARKER,
  SECRET_ENV_KEYS,
  SECRET_REGEX_SOURCES,
  formatEventHuman,
  formatLogRecordHuman,
  Logger,
  createRunLogger,
  normalizeToNightGuardError,
  reportError,
  setReportErrorHook,
  EventLogSink,
} from './logging/index.js';
export type {
  LogLevel,
  LoggerOptions,
  LogMeta,
  ReportErrorHook,
  EventLogSinkOptions,
  OmegaHookCallbacks,
} from './logging/index.js';
export {
  ExecaGit,
  defaultGit,
  LocalRepositoryAdapter,
  computeRepositoryId,
  DefaultRepositoryScanner,
  DefaultBranchDetector,
  DefaultHealthAnalyzer,
} from './repository/index.js';
export type {
  Git,
  GitCommandResult,
  GitRunOptions,
  ScanOptions,
  BranchDetectOptions,
  HealthAnalyzer,
  SonarHealthInput,
} from './repository/index.js';
export * from './integrations/github/index.js';
export * from './pr-monitoring/index.js';
export {
  computeTaskSummary,
  ReportBuilder,
  renderMarkdown,
  renderHtml,
  escapeHtml,
  renderJson,
  validateMorningReportJson,
  resolveMorningReportSchemaPath,
  loadMorningReportJsonSchema,
  ReportRenderer,
} from './reporting/index.js';
export type {
  ReportBuilderOptions,
  ReportFormat,
  RenderedReportFile,
  ReportRenderOptions,
} from './reporting/index.js';
export { main, createProgram } from './cli/index.js';
