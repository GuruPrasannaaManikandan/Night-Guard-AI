/** Dependency monitoring records (doc 02 §9, F31–F33, F38). */
import type { DataStatus, NightGuardError } from '../contracts/common.js';

export type DependencyType = 'prod' | 'dev' | 'peer' | 'optional';
export interface DependencyRecord {
  name: string;
  installedVersion: string | null;
  declaredRange: string;
  manager: 'npm' | 'pnpm';
  type: DependencyType;
  manifest: string;
}
export interface DependencyCoverage {
  parsed: string[];
  unsupported: string[];
  malformed: string[];
}
export interface OutdatedRecord {
  name: string;
  current: string | null; // null: not installed in this checkout
  wanted: string;
  latest: string;
}
export interface VulnerabilityFinding {
  package: string;
  installedVersion: string | null;
  advisoryId: string;
  url?: string;
  severity: string;
  title?: string;
}
export interface DependencyReportSection {
  detected: DependencyRecord[];
  executed: never[]; // F36 is deferred (P2)
  failed: { operation: 'outdated' | 'audit'; error: NightGuardError }[];
  skipped: { name: string; from: string | null; to: string; reason: string }[];
  risks: VulnerabilityFinding[];
  coverage: DependencyCoverage & { partial: boolean };
  sections: Record<'dependencies' | 'dependencies_outdated' | 'dependencies_vulnerabilities', DataStatus> & {
    dependencies_updates: 'not_attempted';
  };
}
