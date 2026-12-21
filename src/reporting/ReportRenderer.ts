import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  err,
  makeError,
  ok,
  type EventBus,
  type MorningReport,
  type Result,
} from '../contracts/index.js';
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

export class ReportRenderer {
  async render(
    report: MorningReport,
    options: ReportRenderOptions,
  ): Promise<Result<RenderedReportFile[]>> {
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
      return err(
        makeError({
          code: 'REPORT_WRITE_FAILED',
          category: 'internal',
          message: `Failed to create report output directory "${options.outDir}": ${e instanceof Error ? e.message : String(e)}`,
          component: 'reporting/ReportRenderer',
          operation: 'render',
          retryable: false,
          runId: report.runId,
          details: { outDir: options.outDir },
        }),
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
        return err(
          makeError({
            code: 'REPORT_WRITE_FAILED',
            category: 'internal',
            message: `Failed to write ${fileName} to "${filePath}": ${e instanceof Error ? e.message : String(e)}`,
            component: 'reporting/ReportRenderer',
            operation: 'render',
            retryable: false,
            runId: report.runId,
            details: { filePath, format: fmt },
          }),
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
