import type {
  MaintenanceSession,
  QualityGateResult,
  RecoveryRecord,
  Result,
  RunId,
} from '../contracts/index.js';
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

export interface WorkflowEngineLike {
  start(session: MaintenanceSession): Promise<void>;
  resume(runId: RunId, plan: RecoveryRecord): Promise<void>;
  requestStop?(reason: string): Promise<void>;
}

export interface RecoveryServiceLike {
  plan(runId: RunId): Promise<Result<RecoveryRecord>>;
  apply(record: RecoveryRecord): Promise<void>;
}

export interface SonarClientLike {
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
  probe(): Promise<Result<{ packageVersion?: string; modelReachable: boolean; detail?: string }>>;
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
  workflowEngine?: WorkflowEngineLike;
  recoveryService?: RecoveryServiceLike;
  sonarClient?: SonarClientLike;
  tirionPreflight?: TirionPreflightLike;
  omegaProbe?: OmegaProbeLike;
  doctorRunner?: (opts: {
    only?: string[];
    cwd: string;
    env: Record<string, string | undefined>;
    configPath?: string;
  }) => Promise<DoctorCheckResult[]>;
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
