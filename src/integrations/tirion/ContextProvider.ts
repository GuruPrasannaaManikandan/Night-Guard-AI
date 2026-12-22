/** F50: code around the issue line plus the rule text; at most 400 lines / 40 KB, redacted (doc 02 §3.5). */
import { readFile, realpath } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import type { Result } from '../../contracts/common.js';
import type { RepairPlan } from '../../contracts/maintenance.js';
import type { Workspace } from '../../contracts/workspace.js';
import { fail, makeError, ok } from '../../core/errors.js';
import { isSafeRelativePath } from '../../core/protectedPaths.js';
import type { ContextPart, ContextProvider, IssueLookup, RedactorPort, RepairContext } from './types.js';

const C = 'integrations/tirion/ContextProvider';
export const CONTEXT_WINDOW = 40;
export const MAX_CONTEXT_LINES = 400;
export const MAX_CONTEXT_BYTES = 40 * 1024;
export const MAX_GUIDANCE_CHARS = 2_000;

type RuleSource = (
  key: string,
) => Promise<Result<{ name: string; htmlDesc?: string | undefined; mdDesc?: string | undefined }>>;

export class FileContextProvider implements ContextProvider {
  constructor(private readonly d: { issueOf: IssueLookup; rule: RuleSource; redactor: RedactorPort }) {}

  async build(plan: RepairPlan, ws: Workspace): Promise<Result<RepairContext>> {
    const missing = (msg: string) =>
      fail(makeError('INSUFFICIENT_CONTEXT', msg, C, 'build', { taskId: plan.taskId }));
    const issue = await this.d.issueOf(plan.issueId);
    if (!issue?.rule || !issue.line) return missing(`${plan.issueId} has no stored rule and line`);

    const root = await realpath(ws.path).catch(() => undefined);
    if (!root) return missing('the workspace does not exist');
    const sources: { path: string; lines: string[]; at: number }[] = [];
    for (const file of plan.files) {
      if (!isSafeRelativePath(file)) return missing(`${file} is not a path inside the workspace`);
      const real = await realpath(resolve(root, file)).catch(() => undefined);
      if (!real) return missing(`${file} does not exist in the workspace`);
      if (!isSafeRelativePath(relative(root, real))) return missing(`${file} links outside the workspace`);
      const lines = (await readFile(real, 'utf8')).split(/\r?\n/);
      const at = file === issue.filePath ? issue.line : 1;
      if (at > lines.length) return missing(`${file} has no line ${at}; the analysis is out of date`);
      sources.push({ path: file, lines, at });
    }

    let redactions = 0;
    const redact = (s: string): string => {
      const out = this.d.redactor.redact(s);
      redactions += count(out) - count(s);
      return out;
    };
    // Shrink the window symmetrically until it fits, so the issue line is always kept.
    let parts: ContextPart[];
    for (let window = CONTEXT_WINDOW; ; window = Math.floor(window / 2)) {
      parts = sources.map(({ path, lines, at }) => {
        const startLine = Math.max(1, at - window);
        const endLine = Math.min(lines.length, at + window);
        return { path, startLine, endLine, text: lines.slice(startLine - 1, endLine).join('\n') };
      });
      const total = parts.reduce((n, p) => n + p.endLine - p.startLine + 1, 0);
      const bytes = parts.reduce((n, p) => n + Buffer.byteLength(p.text), 0);
      if (total <= MAX_CONTEXT_LINES && bytes <= MAX_CONTEXT_BYTES * 0.9) break;
      if (window === 0) return missing('the issue line is too long to send');
    }
    parts = parts.map((p) => ({ ...p, text: redact(p.text) }));
    const text = parts.map(renderPart).join('\n\n');

    // Rule text helps but is not essential: without it the prompt says so instead of failing the repair.
    const rule = await this.d.rule(issue.rule);
    const raw = rule.ok ? (rule.value.mdDesc ?? htmlToText(rule.value.htmlDesc ?? '')) : '';
    return ok({
      taskId: plan.taskId,
      text,
      bytes: Buffer.byteLength(text),
      parts,
      issue: { ...issue, message: redact(issue.message) },
      ...(rule.ok
        ? { rule: { name: rule.value.name, guidance: redact(raw).slice(0, MAX_GUIDANCE_CHARS).trim() } }
        : {}),
      redactions,
    });
  }
}

const count = (s: string): number => s.split('[REDACTED]').length - 1;

function renderPart(p: ContextPart): string {
  const width = String(p.endLine).length;
  const body = p.text
    .split('\n')
    .map((l, i) => `${String(p.startLine + i).padStart(width)} | ${l}`)
    .join('\n');
  // A fence longer than any run of backticks in the code, so the code cannot close it.
  const longest = Math.max(2, ...[...p.text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(longest + 1);
  return `${p.path}, lines ${p.startLine}-${p.endLine}:\n${fence}\n${body}\n${fence}`;
}

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: ' ', amp: '&' };
export function htmlToText(html: string): string {
  return html
    .replace(/<(br|\/p|\/li|\/h\d|\/pre)\s*\/?>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '')
    .replace(/&(lt|gt|quot|#39|nbsp|amp);/g, (_m, e: string) => ENTITIES[e] ?? '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
