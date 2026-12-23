import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { AnalysisResult, QualityGateResult } from '../contracts/verification.js';
import type { CommandRunner } from './CommandRunner.js';
import { mapQualityGate, type SonarProjectStatus } from './QualityGate.js';

/** A fixed version: the scanner gets SONAR_TOKEN, and a release in the middle of a night must not change a run. */
export const SCANNER_PACKAGE = '@sonar/scan@5.1.0';

/** Port to Chetan's SonarClient. */
export interface SonarClientPort {
  getCeTask(ceTaskId: string): Promise<
    | {
        ok: true;
        value: { status: 'PENDING' | 'IN_PROGRESS' | 'SUCCESS' | 'FAILED' | 'CANCELED'; analysisId?: string };
      }
    | { ok: false }
  >;
  getQualityGate(
    q: { analysisId: string } | { pullRequest: string; projectKey: string },
  ): Promise<{ ok: true; value: SonarProjectStatus } | { ok: false }>;
}
export interface SonarAnalysisConfig {
  organization: string;
  projectKey: string;
  hostUrl: string;
  qualityGateTimeoutSec: number;
  pollIntervalMs?: number;
  scannerTimeoutSec?: number;
  sonarToken: string;
}

export function parseReportTask(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf('=');
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((res) => {
    const t = setTimeout(res, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        res();
      },
      { once: true },
    );
  });

/** F57/F58 — branch-analysis mode (primary). */
export class SonarAnalysis {
  constructor(
    private readonly runner: CommandRunner,
    private readonly sonar: SonarClientPort,
    private readonly cfg: SonarAnalysisConfig,
    private readonly now = () => Date.now(),
  ) {}

  async analyse(
    cwd: string,
    branch: string,
    revision: string,
    logDir: string,
    signal?: AbortSignal,
    pr?: { key: string; base: string },
  ): Promise<{ analysis: AnalysisResult; qualityGate: QualityGateResult }> {
    const first = await this.scanOnce(cwd, branch, revision, logDir, signal, undefined);
    // Fallback (doc 03 F57): plans without branch analysis reject sonar.branch.name; analyse as a PR instead.
    if (first.analysis.status === 'failed' && first.scanFailed && pr) {
      return this.scanOnce(cwd, branch, revision, logDir, signal, pr);
    }
    return { analysis: first.analysis, qualityGate: first.qualityGate };
  }

  private async scanOnce(
    cwd: string,
    branch: string,
    revision: string,
    logDir: string,
    signal: AbortSignal | undefined,
    pr: { key: string; base: string } | undefined,
  ): Promise<{ analysis: AnalysisResult; qualityGate: QualityGateResult; scanFailed?: boolean }> {
    const base: AnalysisResult = {
      status: 'unavailable',
      projectKey: this.cfg.projectKey,
      branch,
      ...(pr ? { pullRequest: pr.key } : {}), // Chetan's issue check reads the pull request then
      revision,
      dashboardUrl: `${this.cfg.hostUrl}/dashboard?id=${encodeURIComponent(this.cfg.projectKey)}&branch=${encodeURIComponent(branch)}`,
    };
    // Not `.scannerwork` in the checkout: those files would change the revision that is being verified.
    const workDir = path.join(path.resolve(logDir), pr ? 'scannerwork-pr' : 'scannerwork');
    const scan = await this.runner.run(
      {
        id: pr ? 'sonar-scan-pr' : 'sonar-scan',
        cwd,
        logDir,
        timeoutSec: this.cfg.scannerTimeoutSec ?? 900,
        argv: [
          'npx',
          '--yes',
          SCANNER_PACKAGE,
          `-Dsonar.organization=${this.cfg.organization}`,
          `-Dsonar.projectKey=${this.cfg.projectKey}`,
          `-Dsonar.working.directory=${workDir}`,
          ...(pr
            ? [
                `-Dsonar.pullrequest.key=${pr.key}`,
                `-Dsonar.pullrequest.branch=${branch}`,
                `-Dsonar.pullrequest.base=${pr.base}`,
              ]
            : [`-Dsonar.branch.name=${branch}`]),
          `-Dsonar.host.url=${this.cfg.hostUrl}`,
        ],
        secretEnv: { SONAR_TOKEN: this.cfg.sonarToken },
      },
      signal,
    );
    if (scan.exitCode !== 0)
      return {
        analysis: { ...base, status: 'failed' },
        qualityGate: mapQualityGate({ ok: false }),
        scanFailed: !scan.timedOut,
      };
    const rt = await fs.readFile(path.join(workDir, 'report-task.txt'), 'utf8').catch(() => '');
    const ceTaskId = parseReportTask(rt).ceTaskId;
    if (!ceTaskId)
      return { analysis: { ...base, status: 'unavailable' }, qualityGate: mapQualityGate({ ok: false }) };
    return this.pollAndGate({ ...base, ceTaskId }, signal);
  }

  async pollAndGate(
    base: AnalysisResult & { ceTaskId: string },
    signal?: AbortSignal,
  ): Promise<{ analysis: AnalysisResult; qualityGate: QualityGateResult }> {
    const deadline = this.now() + this.cfg.qualityGateTimeoutSec * 1000;
    const interval = this.cfg.pollIntervalMs ?? 10_000;
    while (this.now() <= deadline && !signal?.aborted) {
      const r = await this.sonar.getCeTask(base.ceTaskId);
      if (r.ok && r.value.status === 'SUCCESS' && r.value.analysisId) {
        const analysis: AnalysisResult = { ...base, status: 'success', analysisId: r.value.analysisId };
        const qg = await this.sonar.getQualityGate({ analysisId: r.value.analysisId });
        return { analysis, qualityGate: mapQualityGate(qg, r.value.analysisId) };
      }
      if (r.ok && (r.value.status === 'FAILED' || r.value.status === 'CANCELED')) {
        return { analysis: { ...base, status: 'failed' }, qualityGate: mapQualityGate({ ok: false }) };
      }
      await sleep(interval, signal);
    }
    return { analysis: { ...base, status: 'unavailable' }, qualityGate: mapQualityGate({ ok: false }) };
  }
}
