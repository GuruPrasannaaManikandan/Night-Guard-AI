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
export interface ScanResult {
  rootPath: string;
  scannedAt: ISODateTime;
  files: { path: string; sizeBytes: number; language?: string }[];
  manifests: { path: string; kind: 'npm' | 'maven' | 'gradle' | 'python' | 'go' | 'sonar' | 'other' }[];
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
