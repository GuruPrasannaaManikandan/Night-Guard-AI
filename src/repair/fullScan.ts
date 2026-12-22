/**
 * F14: a second scan that shows every issue of the repaired code.
 *
 * SonarQube Cloud has two branch types (checked on demo-target, 2026-12-22):
 *   short-lived  the quality gate is computed, but issues that also exist on main are not listed;
 *   long-lived   every issue is listed, but the first scan has no quality gate (`NONE`).
 * So the repair branch stays short-lived for the gate, and the same code is scanned once more under a
 * `nightguard-full/` name. The project's long-lived branch pattern must match that name (see FULL_PATTERN).
 */
import { join } from 'node:path';
import type { Workspace } from '../contracts/repair.js';
import type { AnalysisResult } from '../contracts/verification.js';

export const FULL_PREFIX = 'nightguard-full/';
/** SonarQube Cloud: project > Branches > Long-lived branches pattern. It applies to a branch's first scan. */
export const FULL_PATTERN = '(branch|release)-.*|nightguard-full/.*';

export const fullScanBranch = (branch: string): string => FULL_PREFIX + branch.replace(/^nightguard\//, '');

/** The part of Deeraj's `SonarAnalysis` that is used here. */
export interface AnalysisPort {
  analyse(
    cwd: string,
    branch: string,
    revision: string,
    logDir: string,
    signal?: AbortSignal,
  ): Promise<{ analysis: AnalysisResult }>;
}
export type FullScan = (
  ws: Workspace,
  branch: string,
  revision: string,
  signal?: AbortSignal,
) => Promise<AnalysisResult>;

/** Its own log folder: SonarAnalysis writes fixed file names, and the first scan's files must survive. */
export const fullScanWith =
  (analysis: () => AnalysisPort, logRoot: string): FullScan =>
  async (ws, branch, revision, signal) => {
    const dir = join(logRoot, `${branch}-${revision.slice(0, 12)}`.replace(/[^\w.-]+/g, '_'));
    return (await analysis().analyse(ws.path, branch, revision, dir, signal)).analysis;
  };
