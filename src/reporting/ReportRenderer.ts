import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { EventBus, MorningReport, Result } from '../contracts/index.js';
import { fail, makeError, ok } from '../core/errors.js';
import { defaultRedactor, type Redactor } from '../logging/Redactor.js';
import { REPORT_INPUTS } from './ReportBuilder.js';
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

function writeAtomicText(filePath: string, content: string): void {
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, content, 'utf8');
  renameSync(tmpPath, filePath);
}

export interface ReportRendererOptions {
  /** For renderAll: files go to `<runsDir>/<runId>/`. */
  runsDir?: string;
  /** Named next to the reporter agent's paragraph. */
  model?: string;
  eventBus?: EventBus;
  /** The paragraph is a model's text: secrets are removed before it is written. */
  redactor?: Redactor;
}

export class ReportRenderer {
  constructor(private readonly o: ReportRendererOptions = {}) {}

  /**
   * Orchestration's port (C13): all formats into the run directory. The reporter agent's paragraph is stored,
   * so a report that is generated again later still has it.
   */
  async renderAll(
    report: MorningReport,
    narrative?: string | MorningReport['narrative'],
  ): Promise<Result<string[]>> {
    const outDir = join(this.o.runsDir ?? 'runs', report.runId);
    const given = typeof narrative === 'string' ? { text: narrative } : narrative;
    const text = (this.o.redactor ?? defaultRedactor).redact(given?.text ?? '').trim();
    const model = this.o.model ?? 'unknown';
    const full: MorningReport = text
      ? { ...report, narrative: { generatedBy: 'reporter-agent', model, ...given, text } }
      : report;
    const written = await this.render(full, {
      format: 'all',
      outDir,
      ...(this.o.eventBus ? { eventBus: this.o.eventBus } : {}),
    });
    if (!written.ok) return written;
    if (text) writeAtomicText(join(outDir, REPORT_INPUTS.narrative), JSON.stringify(full.narrative, null, 2));
    return ok(written.value.map((f) => f.path));
  }

  async render(report: MorningReport, options: ReportRenderOptions): Promise<Result<RenderedReportFile[]>> {
    const formats: ('md' | 'json' | 'html')[] =
      options.format === 'all' ? ['md', 'json', 'html'] : [options.format];

    // Pre-validate JSON before touching disk if json is requested
    let jsonPayload: string | undefined;
    if (formats.includes('json')) {
      const jsonRes = renderJson(report, options.schemaPath);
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

    if (options.eventBus) {
      await options.eventBus.emit({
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
