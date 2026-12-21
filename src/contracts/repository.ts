import type { ISODateTime } from './common.js';
export interface BranchInfo {
  current: string | null; detached: boolean; headSha: string;
  defaultBranch: string; defaultBranchSha: string;
  protectedBranches: string[]; localBranches: string[]; repairBranches: string[];
  source: 'github' | 'origin_head' | 'config';
}
export interface ScanResult {
  rootPath: string; scannedAt: ISODateTime;
  files: { path: string; sizeBytes: number; language?: string }[];
  manifests: { path: string; kind: 'npm' | 'maven' | 'gradle' | 'python' | 'go' | 'sonar' | 'other' }[];
  projectTypes: string[];
  detectedCommands: { build?: string; test?: string };
  warnings: unknown[];
  truncated: boolean;
}
