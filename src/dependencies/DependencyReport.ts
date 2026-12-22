/**
 * F38: the dependency section of the morning report. Detection only: F34–F37 (compatibility, planning,
 * updates, regression) are deferred, so nothing here installs or changes a package.
 */
import type { NightGuardError, Result } from '../contracts/common.js';
import type { ScanResult } from '../contracts/repository.js';
import { scanDependencies } from './DependencyScanner.js';
import { findOutdated, findVulnerabilities, runNpm } from './npm.js';
import type { NpmRunner } from './npm.js';
import type { DependencyReportSection, OutdatedRecord, VulnerabilityFinding } from './types.js';

export const UPDATES_DEFERRED = 'automatic dependency updates are not implemented (F34-F37, P2)';

export function buildDependencySection(i: {
  scan: ReturnType<typeof scanDependencies>;
  outdated: Result<OutdatedRecord[]> | undefined;
  vulnerabilities: Result<VulnerabilityFinding[]> | undefined;
}): DependencyReportSection {
  const { records, coverage } = i.scan;
  const failed: DependencyReportSection['failed'] = [];
  const add = (operation: 'outdated' | 'audit', error: NightGuardError) => failed.push({ operation, error });
  if (i.outdated && !i.outdated.ok) add('outdated', i.outdated.error);
  if (i.vulnerabilities && !i.vulnerabilities.ok) add('audit', i.vulnerabilities.error);
  const state = (r: Result<unknown> | undefined) =>
    !r ? 'not_attempted' : r.ok ? 'available' : 'unavailable';
  return {
    detected: records,
    executed: [],
    failed,
    skipped: i.outdated?.ok
      ? i.outdated.value.map((o) => ({
          name: o.name,
          from: o.current,
          to: o.latest,
          reason: UPDATES_DEFERRED,
        }))
      : [],
    risks: i.vulnerabilities?.ok ? i.vulnerabilities.value : [],
    coverage: { ...coverage, partial: coverage.unsupported.length + coverage.malformed.length > 0 },
    sections: {
      dependencies: coverage.parsed.length ? 'available' : 'unavailable',
      dependencies_outdated: state(i.outdated),
      dependencies_vulnerabilities: state(i.vulnerabilities),
      dependencies_updates: 'not_attempted',
    },
  };
}

/** F31 → F32 → F33 → F38 for the repository root. */
export async function monitorDependencies(
  scan: Pick<ScanResult, 'rootPath' | 'manifests'>,
  npm: NpmRunner = runNpm,
): Promise<DependencyReportSection> {
  const found = scanDependencies(scan);
  if (!found.coverage.parsed.includes('package.json')) {
    return buildDependencySection({ scan: found, outdated: undefined, vulnerabilities: undefined });
  }
  const installed = (name: string) => found.records.find((r) => r.name === name)?.installedVersion ?? null;
  const outdated = await findOutdated(scan.rootPath, npm);
  const vulnerabilities = await findVulnerabilities(scan.rootPath, installed, npm);
  return buildDependencySection({ scan: found, outdated, vulnerabilities });
}
