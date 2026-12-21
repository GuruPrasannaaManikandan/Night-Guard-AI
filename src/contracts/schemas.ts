import { z } from 'zod';
import { ERROR_CODES } from './errors.js';

export const ISODateTimeSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/, 'Expected ISO-8601 UTC timestamp ending in Z');

export const AgentIdSchema = z.enum(['scout', 'planner', 'repair', 'verifier', 'reporter']);

export const DataStatusSchema = z.enum([
  'available',
  'unavailable',
  'not_configured',
  'not_attempted',
]);

export const ErrorCategorySchema = z.enum([
  'config',
  'auth',
  'permission',
  'not_found',
  'rate_limit',
  'network',
  'external_service',
  'invalid_input',
  'timeout',
  'interrupted',
  'state',
  'safety',
  'internal',
]);

export const ErrorCodeSchema = z.enum(ERROR_CODES as [string, ...string[]]);

export const NightGuardErrorSchema = z.object({
  code: ErrorCodeSchema,
  category: ErrorCategorySchema,
  message: z.string(),
  component: z.string(),
  operation: z.string(),
  retryable: z.boolean(),
  runId: z.string().optional(),
  taskId: z.string().optional(),
  details: z.record(z.unknown()).optional(),
  cause: z.object({ name: z.string(), message: z.string() }).optional(),
  occurredAt: ISODateTimeSchema,
});

export const TaskKindSchema = z.enum([
  'sonar_issue',
  'pr_failure',
  'flaky_test',
  'dependency_update',
]);

export const TaskStageSchema = z.enum(['plan', 'repair', 'verify', 'publish', 'report']);
export const TaskPrioritySchema = z.enum(['critical', 'high', 'medium', 'low']);

export const TaskStateSchema = z.enum([
  'queued',
  'assigned',
  'running',
  'verifying',
  'accepted',
  'rejected',
  'failed',
  'interrupted',
  'retry_pending',
  'awaiting_human_review',
  'skipped',
  'cancelled',
]);

export const SessionStateSchema = z.enum([
  'starting',
  'failed_to_start',
  'running',
  'stopping',
  'stopped',
  'interrupted',
  'recovering',
  'completed',
  'failed',
]);

export const AgentStateSchema = z.enum([
  'initialising',
  'idle',
  'running',
  'completed',
  'failed',
  'interrupted',
  'stale',
]);

export const WorkflowKindSchema = z.enum([
  'tech_debt',
  'pr_monitoring',
  'flaky_tests',
  'dependencies',
]);

export const CheckStatusSchema = z.enum([
  'passed',
  'failed',
  'skipped',
  'unavailable',
  'timed_out',
  'pending',
]);

export const OutcomeSchema = z.enum([
  'succeeded',
  'failed',
  'rejected',
  'skipped',
  'interrupted',
  'inconclusive',
  'not_attempted',
  'unavailable',
  'pending',
]);

export const PullRequestRefSchema = z.object({
  number: z.number().int().positive(),
  url: z.string().min(1),
  head: z.string().min(1),
  base: z.string().min(1),
  draft: z.boolean(),
  createdAt: ISODateTimeSchema,
  reused: z.boolean(),
});

export const QualityGateResultSchema = z.object({
  status: z.enum(['passed', 'failed', 'pending', 'unavailable']),
  sonarStatus: z.enum(['OK', 'ERROR', 'NONE', 'WARN']).optional(),
  conditions: z.array(
    z.object({
      metric: z.string(),
      status: z.string(),
      actual: z.string().optional(),
      threshold: z.string().optional(),
    }),
  ),
  analysisId: z.string().optional(),
  retrievedAt: ISODateTimeSchema,
});

export const RecoveryRecordSchema = z.object({
  runId: z.string().min(1),
  recoveredAt: ISODateTimeSchema,
  fromCheckpointSeq: z.number().int().nonnegative(),
  completed: z.array(z.string()),
  toResume: z.array(
    z.object({
      taskId: z.string(),
      action: z.enum(['restart_stage', 'rerun_verification', 'reconcile_pr']),
    }),
  ),
  needsHuman: z.array(z.object({ taskId: z.string(), reason: z.string() })),
  outcome: z.enum(['recovered', 'partially_recovered', 'failed']),
});

export const TaskSummarySchema = z.object({
  total: z.number().int().nonnegative(),
  byState: z.object({
    queued: z.number().int().nonnegative(),
    assigned: z.number().int().nonnegative(),
    running: z.number().int().nonnegative(),
    verifying: z.number().int().nonnegative(),
    accepted: z.number().int().nonnegative(),
    rejected: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    interrupted: z.number().int().nonnegative(),
    retry_pending: z.number().int().nonnegative(),
    awaiting_human_review: z.number().int().nonnegative(),
    skipped: z.number().int().nonnegative(),
    cancelled: z.number().int().nonnegative(),
  }),
});

export const MorningReportSchema = z.object({
  reportVersion: z.literal(1),
  generatedAt: ISODateTimeSchema,
  runId: z.string().min(1),
  product: z.object({
    name: z.literal('NightGuard AI'),
    version: z.string().min(1),
  }),
  session: z.object({
    state: SessionStateSchema,
    startedAt: ISODateTimeSchema,
    endedAt: ISODateTimeSchema.optional(),
    durationMs: z.number().int().nonnegative().optional(),
    recoveries: z.number().int().nonnegative(),
  }),
  repository: z.object({
    fullName: z.string().optional(),
    rootPath: z.string(),
    defaultBranch: z.string(),
    baseSha: z.string(),
  }),
  summary: z.object({
    issuesDiscovered: z.number().int().nonnegative(),
    issuesPrioritised: z.number().int().nonnegative(),
    repairAttempts: z.number().int().nonnegative(),
    accepted: z.number().int().nonnegative(),
    rejected: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    pending: z.number().int().nonnegative(),
    interrupted: z.number().int().nonnegative(),
    awaitingHuman: z.number().int().nonnegative(),
    pullRequests: z.number().int().nonnegative(),
  }),
  taskSummary: TaskSummarySchema,
  tasks: z.array(
    z.object({
      taskId: z.string().min(1),
      issueId: z.string().min(1),
      title: z.string(),
      state: TaskStateSchema,
      attempts: z.number().int().nonnegative(),
      outcome: OutcomeSchema,
      reason: z.string().optional(),
      changedFiles: z.array(z.string()),
      verification: z
        .object({
          build: CheckStatusSchema,
          tests: CheckStatusSchema,
          regression: CheckStatusSchema,
          analysis: z.enum(['success', 'failed', 'pending', 'unavailable']),
          qualityGate: z.enum(['passed', 'failed', 'pending', 'unavailable']),
          issueResolved: z.enum(['yes', 'no', 'inconclusive']),
        })
        .optional(),
      pullRequest: PullRequestRefSchema.optional(),
    }),
  ),
  qualityGate: z.object({
    mainBranch: z.union([
      QualityGateResultSchema,
      z.object({ status: z.literal('unavailable') }),
    ]),
  }),
  agents: z.array(
    z.object({
      agentId: AgentIdSchema,
      tasksHandled: z.number().int().nonnegative(),
      failures: z.number().int().nonnegative(),
      lastStatus: AgentStateSchema,
    }),
  ),
  recoveries: z.array(RecoveryRecordSchema),
  outcomes: z.array(
    z.object({
      ref: z.string().min(1),
      kind: z.enum(['task', 'operation']),
      outcome: OutcomeSchema,
      reason: z.string().min(1),
    }),
  ),
  humanActions: z.array(
    z.object({
      taskId: z.string().optional(),
      action: z.string().min(1),
      reason: z.string().min(1),
    }),
  ),
  prSummaries: z.array(z.unknown()).optional(),
  dependencies: z.unknown().optional(),
  sections: z.record(DataStatusSchema),
  narrative: z
    .object({
      text: z.string(),
      generatedBy: z.literal('reporter-agent'),
      model: z.string(),
    })
    .optional(),
});

export const LogRecordSchema = z.object({
  ts: ISODateTimeSchema,
  level: z.enum(['debug', 'info', 'warn', 'error']),
  runId: z.string().min(1).optional(),
  taskId: z.string().min(1).optional(),
  agentId: AgentIdSchema.optional(),
  component: z.string().min(1),
  event: z.string().optional(),
  operation: z.string().optional(),
  status: z.string().optional(),
  durationMs: z.number().nonnegative().optional(),
  msg: z.string(),
  error: NightGuardErrorSchema.optional(),
});

export const ExecutionEventSchema = z.object({
  eventId: z.string().min(1),
  seq: z.number().int().nonnegative(),
  ts: ISODateTimeSchema,
  runId: z.string().min(1),
  type: z.string().min(1),
  taskId: z.string().optional(),
  agentId: AgentIdSchema.optional(),
  executionId: z.string().optional(),
  status: z.enum(['started', 'succeeded', 'failed', 'info']).optional(),
  durationMs: z.number().nonnegative().optional(),
  error: NightGuardErrorSchema.optional(),
  data: z.record(z.unknown()),
});

export const WorkspaceSchema = z.object({
  path: z.string(),
  branch: z.string(),
  baseSha: z.string(),
  createdAt: ISODateTimeSchema,
});

export const TaskSchema = z.object({
  taskId: z.string().min(1),
  runId: z.string().min(1),
  kind: TaskKindSchema,
  issueId: z.string().min(1),
  title: z.string(),
  priority: TaskPrioritySchema,
  score: z.number(),
  state: TaskStateSchema,
  stage: TaskStageSchema,
  attempt: z.number().int().positive(),
  maxAttempts: z.number().int().positive(),
  dependsOn: z.array(
    z.object({
      taskId: z.string(),
      reason: z.enum(['same_file', 'explicit', 'ordering']),
      requiredState: z.enum(['accepted', 'terminal']),
    }),
  ),
  planId: z.string().optional(),
  workspace: WorkspaceSchema.optional(),
  lastExecutionId: z.string().optional(),
  pullRequest: PullRequestRefSchema.optional(),
  stateReason: z.string().optional(),
  lastError: NightGuardErrorSchema.optional(),
  createdAt: ISODateTimeSchema,
  updatedAt: ISODateTimeSchema,
});

export const AgentStatusRecordSchema = z.object({
  agentId: AgentIdSchema,
  status: AgentStateSchema,
  currentTaskId: z.string().optional(),
  lastError: NightGuardErrorSchema.optional(),
  updatedAt: ISODateTimeSchema,
});

export const MaintenanceSessionSchema = z.object({
  runId: z.string().min(1),
  repositoryId: z.string().min(1),
  state: SessionStateSchema,
  startedAt: ISODateTimeSchema,
  endedAt: ISODateTimeSchema.optional(),
  baseSha: z.string(),
  options: z.object({
    unattended: z.boolean(),
    detach: z.boolean(),
    maxDurationMinutes: z.number(),
    maxTasks: z.number(),
    dryRun: z.boolean(),
    startAt: ISODateTimeSchema.optional(),
    workflows: z.array(WorkflowKindSchema),
  }),
  configHash: z.string(),
  host: z.object({
    hostname: z.string(),
    pid: z.number(),
    platform: z.string(),
    node: z.string(),
  }),
  resumedFrom: z
    .array(z.object({ checkpointId: z.string(), at: ISODateTimeSchema }))
    .optional(),
});

export const WorkflowSchema = z.object({
  workflowId: z.string(),
  runId: z.string(),
  kind: WorkflowKindSchema,
  state: z.enum(['pending', 'running', 'completed', 'failed', 'skipped']),
  taskIds: z.array(z.string()),
});

export const RunStateSchema = z.object({
  schemaVersion: z.number().int().positive(),
  session: MaintenanceSessionSchema,
  workflows: z.array(WorkflowSchema),
  tasks: z.record(TaskSchema),
  agents: z.record(AgentStatusRecordSchema),
  plans: z.record(z.unknown()),
  issues: z.record(z.unknown()),
  lastCheckpointSeq: z.number().int().nonnegative(),
  updatedAt: ISODateTimeSchema,
});

export const AttemptRecordSchema = z.object({
  runId: z.string(),
  taskId: z.string(),
  issueId: z.string(),
  attempt: z.number().int().positive(),
  stage: TaskStageSchema,
  executionId: z.string(),
  status: z.string(),
  startedAt: ISODateTimeSchema,
  endedAt: ISODateTimeSchema.optional(),
  changedFiles: z.array(z.string()).optional(),
  verification: z
    .object({
      decision: z.enum(['accepted', 'rejected']),
      reasons: z.array(z.string()),
    })
    .optional(),
  error: NightGuardErrorSchema.optional(),
});

export const DiagnosisSchema = z
  .object({
    observedError: z.string().min(1),
    evidenceRefs: z.array(z.string().min(1)),
    hypotheses: z.array(
      z.object({
        text: z.string().min(1),
        confidence: z.number().min(0).max(1),
        evidenceRefs: z.array(z.string().min(1)).min(1),
      }),
    ),
    confirmedCause: z.string().min(1).nullable(),
  })
  .refine((d) => d.confirmedCause === null || d.evidenceRefs.length > 0, {
    message: 'confirmedCause cannot be set without evidenceRefs',
    path: ['confirmedCause'],
  });
