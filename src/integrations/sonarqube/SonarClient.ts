/**
 * F07 / F08: the only SonarQube Cloud HTTP client in NightGuard (doc 02 §2.2).
 * Bearer auth, 30 s timeout, 429 / 5xx / network retries with backoff (Retry-After honoured), pagination.
 * The token never appears in an error, and is only ever sent over https (or to a loopback test server).
 */
import type { z } from 'zod';
import type { NightGuardError, Result } from '../../contracts/common.js';
import type { ErrorCode } from '../../contracts/errors.js';
import type { RetrievalMeta, SonarIssue } from '../../contracts/maintenance.js';
import type { QualityGateResult } from '../../contracts/verification.js';
import { NightGuardFailure, fail, makeError, ok } from '../../core/errors.js';
import {
  BranchListSchema,
  CeTaskSchema,
  ComponentShowSchema,
  IssuesSearchSchema,
  ProjectStatusSchema,
  RuleShowSchema,
  SettingsSchema,
  ValidateSchema,
} from './types.js';
import type { RawIssue, RawProjectStatus } from './types.js';

const C = 'integrations/sonarqube';
export const SONAR_BACKOFF_MS: readonly number[] = [2_000, 8_000, 30_000, 60_000];
const MAX_RETRY_AFTER_MS = 300_000;
/** The API refuses to page past this many results; larger result sets are split by severity. */
export const SONAR_RESULT_CAP = 10_000;
const SEVERITIES = ['BLOCKER', 'CRITICAL', 'MAJOR', 'MINOR', 'INFO'] as const;
const TYPES = ['BUG', 'VULNERABILITY', 'CODE_SMELL', 'SECURITY_HOTSPOT'] as const;

export interface SonarConfig {
  baseUrl: string;
  organization: string;
  projectKey: string;
}
export interface SonarProjectInfo {
  key: string;
  name: string;
  organization: string;
  visibility?: string;
}
export interface IssueQuery {
  branch?: string;
  pullRequest?: string;
  resolved?: boolean;
  types?: string[];
  severities?: string[];
  rules?: string[];
  componentKeys?: string[];
  pageSize?: number;
}
export interface SonarRule {
  key: string;
  name: string;
  htmlDesc?: string;
  mdDesc?: string;
}
export interface CeTaskStatus {
  status: 'PENDING' | 'IN_PROGRESS' | 'SUCCESS' | 'FAILED' | 'CANCELED';
  analysisId?: string;
}
/** `SHORT`: SonarQube lists only the issues that are new on the branch. `LONG`: it lists all of them. */
export type SonarBranchType = 'SHORT' | 'LONG' | 'unknown';
export interface QualityGateQuery {
  analysisId?: string;
  projectKey?: string;
  branch?: string;
  pullRequest?: string;
}
export interface SonarClient {
  validateAuth(): Promise<Result<{ valid: boolean }>>;
  getProject(): Promise<Result<SonarProjectInfo>>;
  searchIssues(q: IssueQuery): Promise<Result<{ issues: SonarIssue[]; meta: RetrievalMeta }>>;
  getRule(key: string): Promise<Result<SonarRule>>;
  getCeTask(id: string): Promise<Result<CeTaskStatus>>;
  /** `undefined` when the branch was never analysed. An issue search answers "0 issues" for such a branch. */
  getBranchType(name: string): Promise<Result<SonarBranchType | undefined>>;
  /** Project settings by key; a key without a value is absent. */
  getSettings(keys: readonly string[]): Promise<Result<Record<string, string>>>;
  getQualityGate(q: QualityGateQuery): Promise<Result<QualityGateResult>>;
  /** The unmapped `projectStatus`; Deeraj's SonarAnalysis maps it himself (see `sonarAnalysisPort`). */
  getProjectStatus(q: QualityGateQuery): Promise<Result<RawProjectStatus>>;
}

export interface SonarClientOptions {
  config: SonarConfig;
  token: string | undefined;
  timeoutMs?: number;
  backoffMs?: readonly number[];
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

type Params = Record<string, string | number | boolean | undefined>;
type Page = z.infer<typeof IssuesSearchSchema>;

const isLoopback = (h: string): boolean => h === 'localhost' || h === '127.0.0.1' || h === '[::1]';

export class HttpSonarClient implements SonarClient {
  private readonly base: string;
  private readonly backoff: readonly number[];
  private readonly rules = new Map<string, SonarRule>();

  constructor(private readonly o: SonarClientOptions) {
    let url: URL;
    try {
      url = new URL(o.config.baseUrl);
    } catch {
      throw new NightGuardFailure(makeError('CONFIG_INVALID', 'sonar.baseUrl is not a URL', C, 'configure'));
    }
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.hostname))) {
      throw new NightGuardFailure(
        makeError('CONFIG_INVALID', 'sonar.baseUrl must use https', C, 'configure'),
      );
    }
    this.base = `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
    this.backoff = o.backoffMs ?? SONAR_BACKOFF_MS;
  }

  async validateAuth(): Promise<Result<{ valid: boolean }>> {
    const r = await this.get('/api/authentication/validate', {}, 'authentication.validate', ValidateSchema);
    if (!r.ok) return r;
    if (!r.value.valid)
      return this.err('SONAR_AUTH_FAILED', 'SONAR_TOKEN is not valid', 'authentication.validate');
    return ok({ valid: true });
  }

  async getProject(): Promise<Result<SonarProjectInfo>> {
    const { projectKey, organization } = this.o.config;
    const r = await this.get(
      '/api/components/show',
      { component: projectKey },
      'components.show',
      ComponentShowSchema,
    );
    if (!r.ok) return r;
    const c = r.value.component;
    if (c.key !== projectKey) {
      return this.err(
        'SONAR_PROJECT_NOT_FOUND',
        `SonarQube returned another project: ${c.key}`,
        'components.show',
      );
    }
    return ok({
      key: c.key,
      name: c.name,
      organization: c.organization ?? organization,
      ...(c.visibility ? { visibility: c.visibility } : {}),
    });
  }

  async searchIssues(q: IssueQuery): Promise<Result<{ issues: SonarIssue[]; meta: RetrievalMeta }>> {
    const found = new Map<string, SonarIssue>();
    const first = await this.page(q, 1);
    if (!first.ok) return first;
    const total = totalOf(first.value);
    let pages = 1;
    let whole = true;

    if (total > SONAR_RESULT_CAP) {
      for (const severity of q.severities?.length ? q.severities : SEVERITIES) {
        const part = await this.collect({ ...q, severities: [severity] }, found);
        if (!part.ok) return part;
        pages += part.value.pages;
        whole &&= part.value.whole;
      }
    } else {
      const part = await this.collect(q, found, first.value);
      if (!part.ok) return part;
      pages = part.value.pages;
      whole = part.value.whole;
    }
    const issues = [...found.values()];
    return ok({
      issues,
      meta: {
        total,
        fetched: issues.length,
        complete: whole && issues.length === total,
        pages,
        retrievedAt: new Date().toISOString(),
      },
    });
  }

  async getRule(key: string): Promise<Result<SonarRule>> {
    const cached = this.rules.get(key);
    if (cached) return ok(cached);
    const r = await this.get(
      '/api/rules/show',
      { key, organization: this.o.config.organization },
      'rules.show',
      RuleShowSchema,
    );
    if (!r.ok) return r;
    const { rule } = r.value;
    const html = rule.htmlDesc ?? rule.descriptionSections?.map((s) => s.content).join('\n');
    const out: SonarRule = {
      key: rule.key,
      name: rule.name,
      ...(html ? { htmlDesc: html } : {}),
      ...(rule.mdDesc ? { mdDesc: rule.mdDesc } : {}),
    };
    this.rules.set(key, out);
    return ok(out);
  }

  async getCeTask(id: string): Promise<Result<CeTaskStatus>> {
    const r = await this.get('/api/ce/task', { id }, 'ce.task', CeTaskSchema);
    if (!r.ok) return r;
    const { status, analysisId } = r.value.task;
    return ok({ status, ...(analysisId ? { analysisId } : {}) });
  }

  async getBranchType(name: string): Promise<Result<SonarBranchType | undefined>> {
    const r = await this.get(
      '/api/project_branches/list',
      { project: this.o.config.projectKey },
      'project_branches.list',
      BranchListSchema,
    );
    if (!r.ok) return r;
    const branch = r.value.branches.find((b) => b.name === name);
    if (!branch) return ok(undefined);
    return ok(branch.type === 'SHORT' || branch.type === 'LONG' ? branch.type : 'unknown');
  }

  async getSettings(keys: readonly string[]): Promise<Result<Record<string, string>>> {
    const r = await this.get(
      '/api/settings/values',
      { component: this.o.config.projectKey, keys: keys.join(',') },
      'settings.values',
      SettingsSchema,
    );
    if (!r.ok) return r;
    const out: Record<string, string> = {};
    for (const s of r.value.settings) if (s.value !== undefined) out[s.key] = s.value;
    return ok(out);
  }

  async getProjectStatus(q: QualityGateQuery): Promise<Result<RawProjectStatus>> {
    const params: Params = q.analysisId
      ? { analysisId: q.analysisId }
      : {
          projectKey: q.projectKey ?? this.o.config.projectKey,
          ...(q.pullRequest ? { pullRequest: q.pullRequest } : { branch: q.branch }),
        };
    const r = await this.get(
      '/api/qualitygates/project_status',
      params,
      'qualitygates.status',
      ProjectStatusSchema,
    );
    return r.ok ? ok(r.value.projectStatus) : r;
  }

  async getQualityGate(q: QualityGateQuery): Promise<Result<QualityGateResult>> {
    const r = await this.getProjectStatus(q);
    if (!r.ok) return r;
    const s = r.value;
    const known = (['OK', 'ERROR', 'NONE', 'WARN'] as const).find((v) => v === s.status);
    return ok({
      status: known === 'OK' ? 'passed' : known === 'ERROR' ? 'failed' : 'unavailable',
      ...(known ? { sonarStatus: known } : {}),
      conditions: (s.conditions ?? []).map((c) => ({
        metric: c.metricKey,
        status: c.status,
        ...(c.actualValue !== undefined ? { actual: c.actualValue } : {}),
        ...(c.errorThreshold !== undefined ? { threshold: c.errorThreshold } : {}),
      })),
      ...(q.analysisId ? { analysisId: q.analysisId } : {}),
      retrievedAt: new Date().toISOString(),
    });
  }

  // ---------------------------------------------------------------- pagination
  private page(q: IssueQuery, p: number): Promise<Result<Page>> {
    return this.get(
      '/api/issues/search',
      {
        componentKeys: (q.componentKeys ?? [this.o.config.projectKey]).join(','),
        organization: this.o.config.organization,
        resolved: q.resolved ?? false,
        branch: q.branch,
        pullRequest: q.pullRequest,
        types: q.types?.join(',') || undefined,
        severities: q.severities?.join(',') || undefined,
        rules: q.rules?.join(',') || undefined,
        p,
        ps: this.pageSize(q),
      },
      'issues.search',
      IssuesSearchSchema,
    );
  }
  private pageSize(q: IssueQuery): number {
    return Math.min(500, Math.max(1, q.pageSize ?? 500));
  }

  /**
   * Adds every page of `q` to `into`. A failure on the first page is an error. A transient failure later
   * keeps what was read and reports `whole: false`, so the caller sees `complete: false`, never a silent gap.
   */
  private async collect(
    q: IssueQuery,
    into: Map<string, SonarIssue>,
    first?: Page,
  ): Promise<Result<{ pages: number; whole: boolean }>> {
    const ps = this.pageSize(q);
    let seen = 0;
    for (let p = 1; ; p++) {
      if (p * ps > SONAR_RESULT_CAP) return ok({ pages: p - 1, whole: false });
      const r: Result<Page> = p === 1 && first ? ok(first) : await this.page(q, p);
      if (!r.ok) {
        if (p === 1 || !r.error.retryable) return r;
        return ok({ pages: p - 1, whole: false });
      }
      const paths = new Map(r.value.components?.map((c) => [c.key, c.path]) ?? []);
      for (const raw of r.value.issues) into.set(raw.key, normalise(raw, paths));
      seen += r.value.issues.length;
      if (seen >= totalOf(r.value)) return ok({ pages: p, whole: true });
      if (r.value.issues.length === 0) return ok({ pages: p, whole: false });
    }
  }

  // ---------------------------------------------------------------- HTTP
  private async get<S extends z.ZodType>(
    path: string,
    params: Params,
    op: string,
    schema: S,
  ): Promise<Result<z.infer<S>>> {
    const { token } = this.o;
    if (!token?.trim()) return this.err('SONAR_AUTH_FAILED', 'SONAR_TOKEN is not set', op);
    const url = new URL(this.base + path);
    for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, String(v));

    for (let attempt = 0; ; attempt++) {
      let failure: NightGuardError;
      let wait = this.backoff[attempt];
      try {
        const res = await (this.o.fetch ?? fetch)(url, {
          headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
          redirect: 'manual', // never follow a redirect with the token
          signal: AbortSignal.timeout(this.o.timeoutMs ?? 30_000),
        });
        if (res.ok) {
          const text = await res.text();
          return this.parse(text, op, schema);
        }
        await res.body?.cancel().catch(() => undefined);
        failure = this.statusError(res.status, op);
        const after = retryAfterMs(res.headers.get('retry-after'));
        if (after !== undefined && wait !== undefined) wait = Math.min(after, MAX_RETRY_AFTER_MS);
        if (res.status !== 429 && res.status < 500) return fail(failure);
      } catch (e) {
        const why = e instanceof Error ? e.name : 'unknown error';
        failure = makeError('SONAR_UNAVAILABLE', `SonarQube could not be reached (${why})`, C, op);
      }
      if (wait === undefined) {
        return fail({ ...failure, details: { ...failure.details, attempts: attempt + 1 } });
      }
      await (this.o.sleep ?? defaultSleep)(wait);
    }
  }

  private parse<S extends z.ZodType>(text: string, op: string, schema: S): Result<z.infer<S>> {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return this.err('SONAR_RETRIEVAL_FAILED', 'SonarQube did not return JSON', op);
    }
    const parsed = schema.safeParse(json);
    if (parsed.success) return ok(parsed.data);
    const where = parsed.error.issues.slice(0, 3).map((i) => i.path.join('.') || '(root)');
    return this.err('SONAR_RETRIEVAL_FAILED', `unexpected SonarQube response at ${where.join(', ')}`, op);
  }

  private statusError(status: number, op: string): NightGuardError {
    const details = { httpStatus: status };
    const make = (code: ErrorCode, msg: string, retryable?: boolean) =>
      makeError(code, msg, C, op, { details, ...(retryable !== undefined ? { retryable } : {}) });
    if (status === 401) return make('SONAR_AUTH_FAILED', 'SonarQube rejected SONAR_TOKEN');
    if (status === 403) return make('SONAR_FORBIDDEN', 'SONAR_TOKEN lacks permission for this request');
    if (status === 404 && op === 'components.show') {
      return make('SONAR_PROJECT_NOT_FOUND', `no SonarQube project ${this.o.config.projectKey}`);
    }
    if (status === 429) return make('SONAR_RATE_LIMITED', 'SonarQube rate limit reached');
    if (status >= 500) return make('SONAR_UNAVAILABLE', `SonarQube answered HTTP ${status}`);
    return make('SONAR_RETRIEVAL_FAILED', `SonarQube answered HTTP ${status}`, false);
  }

  private err(code: ErrorCode, message: string, op: string): Result<never> {
    return fail(makeError(code, message, C, op));
  }
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const totalOf = (p: Page): number => p.paging?.total ?? p.total ?? p.issues.length;

export function retryAfterMs(header: string | null, now = Date.now()): number | undefined {
  if (!header) return undefined;
  if (/^\d+$/.test(header.trim())) return Number(header) * 1000;
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

function normalise(raw: RawIssue, paths: Map<string, string | undefined>): SonarIssue {
  const colon = raw.component.indexOf(':');
  // Project keys may contain ':' only in the `group:artifact` form; the API's own path wins when present.
  const filePath = paths.get(raw.component) ?? (colon > 0 ? raw.component.slice(colon + 1) : undefined);
  const type = TYPES.find((t) => t === raw.type);
  const severity = SEVERITIES.find((s) => s === raw.severity);
  const range = raw.textRange;
  return {
    key: raw.key,
    rule: raw.rule,
    ...(type ? { type } : {}),
    ...(severity ? { severity } : {}),
    ...(raw.impacts?.length
      ? { impacts: raw.impacts.map((i) => ({ softwareQuality: i.softwareQuality, severity: i.severity })) }
      : {}),
    component: raw.component,
    ...(filePath ? { filePath } : {}),
    ...(raw.line !== undefined ? { line: raw.line } : {}),
    ...(range
      ? {
          textRange: {
            startLine: range.startLine,
            endLine: range.endLine,
            startOffset: range.startOffset,
            endOffset: range.endOffset,
          },
        }
      : {}),
    message: raw.message,
    status: raw.status,
    ...(raw.effort ? { effort: raw.effort } : {}),
    tags: raw.tags,
    ...isoField('creationDate', raw.creationDate),
    ...isoField('updateDate', raw.updateDate),
  };
}

/** Sonar writes `2026-12-21T10:00:00+0000`; contracts use ISO UTC with milliseconds (§6.4). */
function isoField<K extends string>(key: K, value: string | undefined): Partial<Record<K, string>> {
  const at = value ? Date.parse(value.replace(/([+-]\d{2})(\d{2})$/, '$1:$2')) : Number.NaN;
  return Number.isNaN(at) ? {} : ({ [key]: new Date(at).toISOString() } as Record<K, string>);
}

/** Adapter for Deeraj's `SonarClientPort`, whose `getQualityGate` expects the raw `projectStatus`. */
export function sonarAnalysisPort(client: SonarClient) {
  return {
    getCeTask: (id: string) => client.getCeTask(id),
    getQualityGate: (q: { analysisId: string } | { pullRequest: string; projectKey: string }) =>
      client.getProjectStatus(q),
  };
}
