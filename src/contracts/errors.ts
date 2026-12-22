/**
 * Error code catalogue — INTEGRATION_MATRIX §10.
 * D3 (recommended, pending confirmation): adds NOT_IMPLEMENTED, DEP_REGISTRY_UNAVAILABLE, DEP_AUDIT_UNAVAILABLE.
 * Adding a code requires updating §10 in the same PR.
 */
export type ErrorCategory =
  | 'config'
  | 'auth'
  | 'permission'
  | 'not_found'
  | 'rate_limit'
  | 'network'
  | 'external_service'
  | 'invalid_input'
  | 'timeout'
  | 'interrupted'
  | 'state'
  | 'safety'
  | 'internal';

export type Owner = 'P' | 'C' | 'D' | 'A' | 'shared';

interface CodeSpec {
  category: ErrorCategory;
  retryable: boolean;
  owner: Owner;
}

export const ERROR_CATALOGUE = {
  CONFIG_INVALID: { category: 'config', retryable: false, owner: 'A' },
  CONFIG_MISSING: { category: 'config', retryable: false, owner: 'A' },
  CONFIG_SECRET_IN_FILE: { category: 'config', retryable: false, owner: 'A' },
  REPO_NOT_FOUND: { category: 'invalid_input', retryable: false, owner: 'A' },
  REPO_NOT_GIT: { category: 'invalid_input', retryable: false, owner: 'A' },
  BRANCH_UNKNOWN: { category: 'state', retryable: false, owner: 'A' },
  SCAN_UNREADABLE: { category: 'invalid_input', retryable: false, owner: 'A' },
  GITHUB_AUTH_FAILED: { category: 'auth', retryable: false, owner: 'A' },
  GITHUB_FORBIDDEN: { category: 'permission', retryable: false, owner: 'A' },
  GITHUB_NOT_FOUND: { category: 'not_found', retryable: false, owner: 'A' },
  GITHUB_NO_REMOTE: { category: 'not_found', retryable: false, owner: 'A' },
  GITHUB_RATE_LIMITED: { category: 'rate_limit', retryable: true, owner: 'A' },
  GITHUB_UNAVAILABLE: { category: 'external_service', retryable: true, owner: 'A' },
  SONAR_AUTH_FAILED: { category: 'auth', retryable: false, owner: 'C' },
  SONAR_FORBIDDEN: { category: 'permission', retryable: false, owner: 'C' },
  SONAR_PROJECT_NOT_FOUND: { category: 'not_found', retryable: false, owner: 'C' },
  SONAR_RATE_LIMITED: { category: 'rate_limit', retryable: true, owner: 'C' },
  SONAR_UNAVAILABLE: { category: 'external_service', retryable: true, owner: 'C' },
  SONAR_RETRIEVAL_FAILED: { category: 'external_service', retryable: true, owner: 'C' },
  INSUFFICIENT_CONTEXT: { category: 'safety', retryable: false, owner: 'C' },
  CHANGE_OUT_OF_SCOPE: { category: 'safety', retryable: false, owner: 'C' },
  TIRION_NOT_INSTALLED: { category: 'config', retryable: false, owner: 'C' },
  TIRION_AUTH_MISSING: { category: 'auth', retryable: false, owner: 'C' },
  TIRION_BAD_INVOCATION: { category: 'invalid_input', retryable: false, owner: 'C' },
  TIRION_UNKNOWN_SESSION: { category: 'invalid_input', retryable: false, owner: 'C' },
  TIRION_PERMISSION_DENIED: { category: 'safety', retryable: false, owner: 'C' },
  TIRION_FAILED: { category: 'external_service', retryable: true, owner: 'C' },
  TIRION_CONNECTION_LOST: { category: 'network', retryable: true, owner: 'C' },
  TIRION_TIMEOUT: { category: 'timeout', retryable: true, owner: 'C' },
  TIRION_OUTPUT_MALFORMED: { category: 'external_service', retryable: true, owner: 'C' },
  TIRION_INTERRUPTED: { category: 'interrupted', retryable: true, owner: 'C' },
  DEP_REGISTRY_UNAVAILABLE: { category: 'external_service', retryable: true, owner: 'C' }, // D3
  DEP_AUDIT_UNAVAILABLE: { category: 'external_service', retryable: true, owner: 'C' }, // D3
  OMEGA_INIT_FAILED: { category: 'config', retryable: false, owner: 'P' },
  AGENT_UNAVAILABLE: { category: 'state', retryable: false, owner: 'P' },
  AGENT_RUN_FAILED: { category: 'external_service', retryable: true, owner: 'P' },
  AGENT_MESSAGE_INVALID: { category: 'internal', retryable: false, owner: 'P' },
  HANDOFF_FAILED: { category: 'internal', retryable: true, owner: 'P' },
  TASK_DEPENDENCY_CYCLE: { category: 'state', retryable: false, owner: 'P' },
  ILLEGAL_TRANSITION: { category: 'state', retryable: false, owner: 'P' },
  RUN_LOCKED: { category: 'state', retryable: false, owner: 'P' },
  RUN_NOT_FOUND: { category: 'state', retryable: false, owner: 'P' },
  LIMIT_EXCEEDED: { category: 'timeout', retryable: false, owner: 'P' },
  COMMAND_FAILED: { category: 'external_service', retryable: false, owner: 'D' },
  COMMAND_TIMEOUT: { category: 'timeout', retryable: true, owner: 'D' },
  ISOLATION_FAILED: { category: 'safety', retryable: false, owner: 'D' },
  ILLEGAL_STATE: { category: 'state', retryable: false, owner: 'D' },
  SONAR_ANALYSIS_FAILED: { category: 'external_service', retryable: true, owner: 'D' },
  QUALITY_GATE_UNAVAILABLE: { category: 'external_service', retryable: true, owner: 'D' },
  PR_CREATE_FAILED: { category: 'external_service', retryable: true, owner: 'D' },
  STATE_CORRUPT: { category: 'state', retryable: false, owner: 'D' },
  STATE_INCOMPATIBLE: { category: 'state', retryable: false, owner: 'D' },
  CHECKPOINT_WRITE_FAILED: { category: 'state', retryable: false, owner: 'D' },
  RECOVERY_UNSAFE: { category: 'state', retryable: false, owner: 'D' },
  RETRY_LIMIT_EXCEEDED: { category: 'state', retryable: false, owner: 'D' },
  REPORT_SCHEMA_INVALID: { category: 'internal', retryable: false, owner: 'A' },
  REPORT_WRITE_FAILED: { category: 'internal', retryable: false, owner: 'A' },
  NOT_IMPLEMENTED: { category: 'internal', retryable: false, owner: 'shared' }, // D3
} as const satisfies Record<string, CodeSpec>;

export type ErrorCode = keyof typeof ERROR_CATALOGUE;
export const ERROR_CODES = Object.keys(ERROR_CATALOGUE) as ErrorCode[];
