import type { ISODateTime, NightGuardError } from './common.js';

export interface GitHubRepository {
  owner: string;
  name: string;
  fullName: string;
  defaultBranch: string;
  private: boolean;
  htmlUrl: string;
  permissions?: {
    admin?: boolean;
    maintain?: boolean;
    push?: boolean;
    triage?: boolean;
    pull?: boolean;
  };
}

export interface RepositoryContext {
  repositoryId: string;
  rootPath: string; // absolute
  gitDir: string;
  remotes: { name: string; url: string }[];
  github?: GitHubRepository;
  connectedAt: ISODateTime;
}

export interface BranchInfo {
  current: string | null; // null when detached
  detached: boolean;
  headSha: string;
  defaultBranch: string;
  defaultBranchSha: string;
  protectedBranches: string[]; // always includes defaultBranch
  localBranches: string[];
  repairBranches: string[]; // match ^nightguard/
  source: 'github' | 'origin_head' | 'config';
}

export type ManifestKind = 'npm' | 'maven' | 'gradle' | 'python' | 'go' | 'sonar' | 'other';

export interface ScanResult {
  rootPath: string;
  scannedAt: ISODateTime;
  files: { path: string; sizeBytes: number; language?: string }[];
  manifests: { path: string; kind: ManifestKind }[];
  projectTypes: string[]; // e.g. ['node','typescript']
  detectedCommands: { build?: string; test?: string };
  warnings: NightGuardError[];
  truncated: boolean;
}

export interface RepositoryConfig {
  path: string;
  exclude: string[]; // default ['.git','node_modules','dist','build','coverage','.nightguard']
  protectedPaths: string[]; // globs NightGuard must never modify, default ['.github/**','**/*.lock','**/.env*']
  defaultBranchOverride?: string;
}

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
