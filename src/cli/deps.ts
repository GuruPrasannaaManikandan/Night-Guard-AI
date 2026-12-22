import type { QualityGateResult, Result, RunId, StateStore } from '../contracts/index.js';
import type { GitHubAdapter } from '../integrations/github/GitHubAdapter.js';
import type {
  OrchestrationConfig,
  RecoveryService,
  ResumeSessionInput,
  RunServices,
  RunSessionInput,
  RunSessionOutcome,
} from '../orchestration/index.js';
import type { Git } from '../repository/git.js';
import type { DetachOptions } from '../runtime/Detach.js';
import type { AgentToolset } from '../runtime/omega.js';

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

/** Matches PR #2 OmegaRuntimeFactory.probe(cfg, toolset, runId): Promise<Result<string>>. */
export type OmegaProbeFn = (
  cfg: OrchestrationConfig,
  toolset: AgentToolset,
  runId: RunId,
) => Promise<Result<string>>;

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
  /** Full runtime service bundle used to compose PR #2 runSession / resumeSession. */
  runServices?: RunServices;
  /** Injectable store (for tests or composition root). */
  store?: StateStore;
  /** Injectable PR #2 runSession (C18). */
  runSession?: (input: RunSessionInput) => Promise<RunSessionOutcome>;
  /** Injectable PR #2 resumeSession (C22). */
  resumeSession?: (input: ResumeSessionInput) => Promise<RunSessionOutcome>;
  /** Injectable PR #2 spawnDetached (F74). */
  spawnDetached?: (
    opts: DetachOptions,
    store: Pick<StateStore, 'readEvents' | 'writeArtifact'>,
  ) => Promise<Result<{ pid: number }>>;
  /** Injectable recovery service (used by `resume --dry-run` or composition). */
  recoveryService?: RecoveryService;
  /** Chetan's shared SonarClient port (used by `doctor` and `report`). */
  sonarClient?: SonarClientLike;
  /** Chetan's TirionAdapter preflight port (used by `doctor`). */
  tirionPreflight?: TirionPreflightLike;
  /** Prasannaa's OmegaRuntimeFactory.probe (used by `doctor`). */
  omegaProbe?: OmegaProbeFn;
  /** Custom doctor runner (for CLI tests). */
  doctorRunner?: (opts: {
    only?: string[];
    cwd: string;
    env: Record<string, string | undefined>;
    configPath?: string;
  }) => Promise<DoctorCheckResult[]>;
  /** Override CLI entrypoint script for detached child spawning (defaults to current CLI entry). */
  cliEntryPath?: string;
  stopTimeoutMs?: number;
  stopPollIntervalMs?: number;
  now?: () => number;
}

export const defaultCliIo: CliIo = {
  stdout: (line: string) => {
    process.stdout.write(`${line}\n`);
  },
  stderr: (line: string) => {
    process.stderr.write(`${line}\n`);
  },
};
