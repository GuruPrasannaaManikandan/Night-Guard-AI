import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { EventBus, MorningReport, Result } from '../contracts/index.js';
import { fail, makeError, ok } from '../core/errors.js';
import { defaultRedactor } from '../logging/Redactor.js';
import type { Redactor } from '../logging/Redactor.js';
import { renderHtml } from './renderHtml.js';
import { renderJson } from './renderJson.js';
import { renderMarkdown } from './renderMarkdown.js';

export type ReportFormat = 'md' | 'json' | 'html' | 'all';

export interface RenderedReportFile {
  format: 'md' | 'json' | 'html';
  path: string;
}

export interface ReportRenderOptions {
  format: ReportFormat;
  outDir: string;
  schemaPath?: string;
  eventBus?: EventBus;
}

export interface ReportRendererConfig {
  runsDir?: string;
  outDir?: string;
  schemaPath?: string;
  model?: string;
  eventBus?: EventBus;
  redactor?: Redactor;
}

function writeAtomicText(filePath: string, content: string): void {
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, content, 'utf8');
  renameSync(tmpPath, filePath);
}

export class ReportRenderer {
  private readonly runsDir: string;
  private readonly defaultOutDir?: string;
  private readonly schemaPath?: string;
  private readonly model: string;
  private readonly eventBus?: EventBus;
  private readonly redactor: Redactor;

  constructor(config: ReportRendererConfig = {}) {
    this.runsDir = config.runsDir ?? 'runs';
    this.defaultOutDir = config.outDir;
    this.schemaPath = config.schemaPath;
    this.model = config.model ?? 'unknown';
    this.eventBus = config.eventBus;
    this.redactor = config.redactor ?? defaultRedactor;
  }

  /**
   * Shared orchestration port (PR #2 C13 / src/orchestration/ports.ts):
   * attaches the optional reporter-agent narrative, validates, and writes report.md, report.json, report.html.
   */
  async renderAll(
    report: MorningReport,
    narrative?: string | MorningReport['narrative'],
  ): Promise<Result<string[]>> {
    const withNarrative: MorningReport = this.attachNarrative(report, narrative);
    const outDir = this.defaultOutDir ?? join(this.runsDir, withNarrative.runId);
    const rendered = await this.render(withNarrative, {
      format: 'all',
      outDir,
      schemaPath: this.schemaPath,
      eventBus: this.eventBus,
    });
    if (!rendered.ok) return rendered;
    return ok(rendered.value.map((f) => f.path));
  }

  private attachNarrative(
    report: MorningReport,
    narrative?: string | MorningReport['narrative'],
  ): MorningReport {
    if (!narrative) return report;
    if (typeof narrative === 'string') {
      const text = this.redactor.redact(narrative).trim();
      if (!text) return report;
      return {
        ...report,
        narrative: {
          text,
          generatedBy: 'reporter-agent',
          model: this.model,
        },
      };
    }
    return {
      ...report,
      narrative: {
        ...narrative,
        text: this.redactor.redact(narrative.text),
      },
    };
  }

  async render(report: MorningReport, options: ReportRenderOptions): Promise<Result<RenderedReportFile[]>> {
    const formats: ('md' | 'json' | 'html')[] =
      options.format === 'all' ? ['md', 'json', 'html'] : [options.format];

    // Pre-validate JSON before touching disk if json is requested
    let jsonPayload: string | undefined;
    if (formats.includes('json')) {
      const jsonRes = renderJson(report, options.schemaPath ?? this.schemaPath);
      if (!jsonRes.ok) {
        return jsonRes;
      }
      jsonPayload = jsonRes.value;
    }

    try {
      mkdirSync(options.outDir, { recursive: true });
    } catch (e) {
      return fail(
        makeError(
          'REPORT_WRITE_FAILED',
          `Failed to create report output directory "${options.outDir}": ${e instanceof Error ? e.message : String(e)}`,
          'reporting/ReportRenderer',
          'render',
          { runId: report.runId, details: { outDir: options.outDir } },
        ),
      );
    }

    const written: RenderedReportFile[] = [];

    for (const fmt of formats) {
      const fileName = fmt === 'md' ? 'report.md' : fmt === 'json' ? 'report.json' : 'report.html';
      const filePath = join(options.outDir, fileName);

      let content: string;
      if (fmt === 'md') {
        content = renderMarkdown(report);
      } else if (fmt === 'html') {
        content = renderHtml(report);
      } else {
        content = jsonPayload!;
      }

      try {
        writeAtomicText(filePath, content);
        written.push({ format: fmt, path: filePath });
      } catch (e) {
        return fail(
          makeError(
            'REPORT_WRITE_FAILED',
            `Failed to write ${fileName} to "${filePath}": ${e instanceof Error ? e.message : String(e)}`,
            'reporting/ReportRenderer',
            'render',
            { runId: report.runId, details: { filePath, format: fmt } },
          ),
        );
      }
    }

    const bus = options.eventBus ?? this.eventBus;
    if (bus) {
      await bus.emit({
        runId: report.runId,
        type: 'report.generated',
        status: 'succeeded',
        data: {
          formats: written.map((w) => w.format),
          paths: written.map((w) => w.path),
        },
      });
    }

    return ok(written);
  }
}
