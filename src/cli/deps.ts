import type { QualityGateResult, Result } from '../contracts/index.js';
import type { GitHubAdapter } from '../integrations/github/GitHubAdapter.js';
import type { Git } from '../repository/git.js';

export type DoctorCheckStatus = 'pass' | 'fail' | 'warn' | 'not_configured';

export interface DoctorCheckResult {
  id: string;
  status: DoctorCheckStatus;
  detail: string;
  required: boolean;
}

export interface DoctorReport {
  ok: boolean;
  checkedAt: string;
  checks: DoctorCheckResult[];
}

export interface SonarClientLike {
  getSettings(keys: readonly string[]): Promise<Result<Record<string, string>>>;
  validateAuth(): Promise<Result<{ valid: boolean }>>;
  getProject(): Promise<Result<{ key: string; name: string; organization: string }>>;
  getQualityGate(q: {
    analysisId?: string;
    branch?: string;
    pullRequest?: string;
  }): Promise<Result<QualityGateResult>>;
}

export interface TirionPreflightLike {
  preflight(): Promise<Result<{ version: string; authConfigured: boolean }>>;
}

export interface OmegaProbeLike {
  probe(): Promise<Result<string>>;
}

export interface CliIo {
  stdout(line: string): void;
  stderr(line: string): void;
}

export interface CliDeps {
  cwd?: string;
  env?: Record<string, string | undefined>;
  io?: CliIo;
  git?: Git;
  githubAdapterFactory?: (token?: string) => GitHubAdapter;
  /** Script a detached child is started with; default: the running one (dist/cli.js). */
  entry?: string;
  sonarClient?: SonarClientLike;
  tirionPreflight?: TirionPreflightLike;
  omegaProbe?: OmegaProbeLike;
  doctorRunner?: (opts: { only?: string[]; cwd: string }) => Promise<DoctorCheckResult[]>;
  stopTimeoutMs?: number;
  stopPollIntervalMs?: number;
}

export const defaultCliIo: CliIo = {
  stdout: (line: string) => {
    process.stdout.write(`${line}\n`);
  },
  stderr: (line: string) => {
    process.stderr.write(`${line}\n`);
  },
};
