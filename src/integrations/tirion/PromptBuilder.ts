/** F48: renders prompts/repair.v1.md and saves it as runs/<runId>/prompts/<taskId>-<attempt>.md. */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RunId } from '../../contracts/common.js';
import type { RepairPlan } from '../../contracts/maintenance.js';
import type { PromptBuilder, RepairContext, RepairPrompt } from './types.js';

/** Same relative location from src/ and from the built dist/. */
const TEMPLATE = fileURLToPath(new URL('../../../prompts/repair.v1.md', import.meta.url));

export const REQUIRED_SECTIONS: readonly string[] = [
  'Task',
  'Issue',
  'Rule guidance',
  'Code context',
  'Files you may modify',
  'Constraints',
  'Done when',
];

export class TemplatePromptBuilder implements PromptBuilder {
  private readonly template: string;
  constructor(
    private readonly o: { runId: RunId; runsDir: string; commands?: { build?: string; test?: string } },
  ) {
    this.template = readFileSync(TEMPLATE, 'utf8').replace(/\r\n/g, '\n');
  }

  build(
    plan: RepairPlan,
    ctx: RepairContext,
    attempt: number,
    previous: readonly string[] = [],
  ): RepairPrompt {
    const { issue } = ctx;
    const { build, test } = this.o.commands ?? {};
    const commands = [
      build && `the build command \`${build}\``,
      test && `the test command \`${test}\``,
    ].filter(Boolean);
    const values: Record<string, string> = {
      objective: oneLine(plan.objective),
      taskId: plan.taskId,
      attempt: String(attempt),
      previous: previous.length
        ? `\nAn earlier attempt was not accepted: ${previous.map(oneLine).join('; ')}. Take a different approach.`
        : '',
      rule: issue.rule ?? 'unknown',
      ruleName: ctx.rule?.name ? `(${oneLine(ctx.rule.name)})` : '',
      severity: issue.sourceSeverity ?? 'not given',
      type: issue.sourceType ?? issue.category,
      location: `${issue.filePath ?? 'unknown'}:${issue.line ?? '?'}`,
      message: oneLine(issue.message),
      // Quoted, so headings inside the rule text cannot pose as sections of this prompt.
      ruleGuidance: (ctx.rule?.guidance || 'No rule description was available.').replace(/^/gm, '> '),
      context: ctx.text,
      files: plan.files.map((f) => `- ${f}`).join('\n'),
      constraints: plan.constraints.map((c) => `- ${oneLine(c)}`).join('\n'),
      expectedOutcome: oneLine(plan.expectedOutcome),
      commands: commands.length
        ? `${commands.join(' and ')} must still pass.`.replace(/^./, (c) => c.toUpperCase())
        : 'No build or test command was detected; keep the code compiling.',
    };
    // One pass: placeholders inside inserted code or messages are not expanded.
    const text = this.template.replace(/\{\{(\w+)\}\}/g, (_m, key: string) => {
      const v = values[key];
      if (v === undefined) throw new Error(`prompt template has an unknown placeholder: ${key}`);
      return v;
    });
    const path = resolve(join(this.o.runsDir, this.o.runId, 'prompts', `${plan.taskId}-${attempt}.md`));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    return {
      promptId: `pr-${plan.taskId}-${attempt}`,
      taskId: plan.taskId,
      templateVersion: 'repair.v1',
      text,
      sha256: createHash('sha256').update(text).digest('hex'),
      path,
    };
  }
}

const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();
