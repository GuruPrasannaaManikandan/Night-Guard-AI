import type { DependencyReportSection } from '../dependencies/index.js';

/** The parts of the dependency section (F38, untyped in MorningReport) that the readable reports show. */
export function dependencyOverview(section: unknown): {
  detected: number;
  outdated: DependencyReportSection['skipped'];
  risks: DependencyReportSection['risks'];
} {
  const s = section as Partial<DependencyReportSection>;
  return { detected: s.detected?.length ?? 0, outdated: s.skipped ?? [], risks: s.risks ?? [] };
}
