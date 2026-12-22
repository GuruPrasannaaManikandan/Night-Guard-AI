/**
 * Repository — INTEGRATION_MATRIX §7.2. Producer: Agneay (transcribed, not implemented here).
 */
import type { ISODateTime, NightGuardError } from './common.js';

export interface RepositoryContext {
  repositoryId: string;
  rootPath: string;
  gitDir: string;
  remotes: { name: string; url: string }[];
  github?: GitHubRepository;
  connectedAt: ISODateTime;
}
export interface GitHubRepository {
  owner: string;
  name: string;
  fullName: string;
  defaultBranch: string;
  private: boolean;
  htmlUrl: string;
  /** What the token may do here, when GitHub says so (F02). */
  permissions?: { admin?: boolean; maintain?: boolean; push?: boolean; triage?: boolean; pull?: boolean };
}
export interface BranchInfo {
  current: string | null;
  detached: boolean;
  headSha: string;
  defaultBranch: string;
  defaultBranchSha: string;
  protectedBranches: string[];
  localBranches: string[];
  repairBranches: string[];
  source: 'github' | 'origin_head' | 'config';
}
export type ManifestKind = 'npm' | 'maven' | 'gradle' | 'python' | 'go' | 'sonar' | 'other';
export interface ScanResult {
  rootPath: string;
  scannedAt: ISODateTime;
  files: { path: string; sizeBytes: number; language?: string }[];
  manifests: { path: string; kind: ManifestKind }[];
  projectTypes: string[];
  detectedCommands: { build?: string; test?: string };
  warnings: NightGuardError[];
  truncated: boolean;
}
export interface RepositoryConfig {
  path: string;
  exclude: string[];
  protectedPaths: string[];
  defaultBranchOverride?: string;
}

/** F05 repository health. A value that could not be measured is null, never 0. */
export interface RepositoryHealthItem {
  metric: string;
  value: number | string | boolean | null;
  status: 'measured' | 'unavailable' | 'not_configured';
  source: string;
}
export interface RepositoryHealth {
  generatedAt: ISODateTime;
  items: RepositoryHealthItem[];
}
