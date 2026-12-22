/**
 * Runtime validation (zod) — INTEGRATION_MATRIX §7: `<Type>Schema` per contract type.
 * This file holds the schemas orchestration validates at runtime. Owners add their own types' schemas
 * here (D10: one data schema per EventType, written by the emitting owner).
 */
import { z } from 'zod';
import { AGENT_IDS } from './common.js';
import type { AgentId } from './common.js';
import { ERROR_CODES } from './errors.js';
import type { ErrorCode } from './errors.js';
import { EVENT_TYPES } from './events.js';
import type { EventType } from './events.js';
import { DISCOVERY_TASK_ID_RE, RUN_ID_RE, TASK_ID_RE } from './ids.js';
import { TASK_KINDS, TASK_STATES } from './tasks.js';
import type { TaskKind, TaskState } from './tasks.js';

export const ISODateTimeSchema = z.iso.datetime({ offset: false, precision: 3 });
export const RunIdSchema = z.string().regex(RUN_ID_RE, 'runId must match ng-YYYYMMDD-HHMMSS-xxxxxx');
export const TaskIdSchema = z.string().regex(TASK_ID_RE, 'taskId must match t-<16 hex>');
export const DiscoveryTaskIdSchema = z
  .string()
  .regex(DISCOVERY_TASK_ID_RE, 'discoveryTaskId must match dt-<runId>-NNN');
export const WorkItemIdSchema = z.union([TaskIdSchema, DiscoveryTaskIdSchema]);
export const AgentIdSchema = z.enum(AGENT_IDS as [AgentId, ...AgentId[]]);
export const TaskStateSchema = z.enum(TASK_STATES as [TaskState, ...TaskState[]]);
export const TaskKindSchema = z.enum(TASK_KINDS as [TaskKind, ...TaskKind[]]);
export const TaskStageSchema = z.enum(['discover', 'plan', 'repair', 'verify', 'publish', 'report']);
export const ErrorCodeSchema = z.enum(ERROR_CODES as [ErrorCode, ...ErrorCode[]]);
export const EventTypeSchema = z.enum(EVENT_TYPES as unknown as [EventType, ...EventType[]]);

export const NightGuardErrorSchema = z.object({
  code: ErrorCodeSchema,
  category: z.enum([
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
  ]),
  message: z.string(),
  component: z.string().min(1),
  operation: z.string().min(1),
  retryable: z.boolean(),
  runId: RunIdSchema.optional(),
  taskId: TaskIdSchema.optional(),
  details: z.record(z.string(), z.unknown()).optional(),
  cause: z.object({ name: z.string(), message: z.string() }).optional(),
  occurredAt: ISODateTimeSchema,
});

export const AgentMessageSchema = z.object({
  messageId: z.string().length(26, 'messageId must be a ULID'),
  runId: RunIdSchema,
  taskId: WorkItemIdSchema,
  correlationId: z.string().regex(/^x-.+-\d+-(discover|plan|repair|verify|publish|report)$/),
  from: AgentIdSchema,
  to: AgentIdSchema,
  type: z.enum(['stage_output', 'stage_failed', 'needs_human', 'uncertain', 'ack']),
  payload: z.unknown(),
  sentAt: ISODateTimeSchema,
});

export const TaskDependencySchema = z.object({
  taskId: TaskIdSchema,
  reason: z.enum(['same_file', 'explicit', 'ordering']),
  requiredState: z.enum(['accepted', 'terminal']),
});

export const TaskSchema = z.object({
  taskId: TaskIdSchema,
  runId: RunIdSchema,
  kind: TaskKindSchema,
  issueId: z.string().min(1),
  title: z.string(),
  priority: z.enum(['critical', 'high', 'medium', 'low']),
  score: z.number(),
  state: TaskStateSchema,
  stage: TaskStageSchema,
  attempt: z.number().int().min(1),
  maxAttempts: z.number().int().min(1).max(5),
  dependsOn: z.array(TaskDependencySchema),
  discoveryTaskId: DiscoveryTaskIdSchema.optional(),
  planId: z.string().optional(),
  workspace: z
    .object({ path: z.string(), branch: z.string(), baseSha: z.string(), createdAt: ISODateTimeSchema })
    .optional(),
  lastExecutionId: z.string().optional(),
  pullRequest: z
    .object({
      number: z.number().int(),
      url: z.string(),
      head: z.string(),
      base: z.string(),
      draft: z.boolean(),
      createdAt: ISODateTimeSchema,
      reused: z.boolean(),
    })
    .optional(),
  stateReason: z.string().optional(),
  lastError: NightGuardErrorSchema.optional(),
  createdAt: ISODateTimeSchema,
  updatedAt: ISODateTimeSchema,
});

export const AgentStatusRecordSchema = z.object({
  agentId: AgentIdSchema,
  status: z.enum(['initialising', 'idle', 'running', 'completed', 'failed', 'interrupted', 'stale']),
  currentTaskId: WorkItemIdSchema.optional(),
  lastError: NightGuardErrorSchema.optional(),
  updatedAt: ISODateTimeSchema,
});

export const DiscoveryCycleSchema = z.object({
  discoveryTaskId: DiscoveryTaskIdSchema,
  runId: RunIdSchema,
  cycle: z.number().int().min(1),
  state: z.enum(['running', 'completed', 'failed', 'interrupted']),
  startedAt: ISODateTimeSchema,
  endedAt: ISODateTimeSchema.optional(),
  createdTaskIds: z.array(TaskIdSchema),
  linkedTaskIds: z.array(TaskIdSchema),
  error: NightGuardErrorSchema.optional(),
});

export const ExecutionEventSchema = z.object({
  eventId: z.string().length(26),
  seq: z.number().int().min(0),
  ts: ISODateTimeSchema,
  runId: RunIdSchema,
  type: EventTypeSchema,
  taskId: WorkItemIdSchema.optional(),
  agentId: AgentIdSchema.optional(),
  executionId: z.string().optional(),
  status: z.enum(['started', 'succeeded', 'failed', 'info']).optional(),
  durationMs: z.number().int().min(0).optional(),
  error: NightGuardErrorSchema.optional(),
  data: z.record(z.string(), z.unknown()),
});

/**
 * D10: `data` schemas for the events orchestration (P) emits, keyed by EventType. Fields are the §8
 * required fields; extra fields are allowed. Other owners add theirs.
 */
export const EventDataSchemas: Partial<Record<EventType, z.ZodType>> = {
  'session.started': z.looseObject({ options: z.unknown(), baseSha: z.string() }),
  'session.failed_to_start': z.looseObject({ error: z.unknown() }),
  'session.scheduled': z.looseObject({ startAt: ISODateTimeSchema }),
  'session.shutdown_requested': z.looseObject({ signal: z.string() }),
  'session.stopped': z.looseObject({ reason: z.string() }),
  'session.completed': z.looseObject({ summary: z.unknown() }),
  'agent.initialised': z.looseObject({ agentId: AgentIdSchema, to: z.string() }),
  'agent.status_changed': z.looseObject({ agentId: AgentIdSchema, from: z.string(), to: z.string() }),
  'agent.failed': z.looseObject({ agentId: AgentIdSchema, stage: z.string() }),
  'agent.message': z.looseObject({
    messageId: z.string(),
    from: AgentIdSchema,
    to: AgentIdSchema,
    type: z.string(),
  }),
  'agent.message_rejected': z.looseObject({ reason: z.string() }),
  'task.assigned': z.looseObject({ agentId: AgentIdSchema, stage: TaskStageSchema }),
  'task.state_changed': z.looseObject({ from: TaskStateSchema, to: TaskStateSchema }),
  'task.handoff': z.looseObject({ from: AgentIdSchema, to: AgentIdSchema, outputRef: z.string() }),
  'task.handoff_failed': z.looseObject({ from: AgentIdSchema, to: AgentIdSchema }),
  'task.started': z.looseObject({ stage: TaskStageSchema }),
  'task.finished': z.looseObject({ stage: TaskStageSchema, state: TaskStateSchema }),
  'discovery.started': z.looseObject({ cycle: z.number().int() }),
  'discovery.completed': z.looseObject({ cycle: z.number().int(), state: z.string() }),
  'limit.exceeded': z.looseObject({ limit: z.string(), value: z.unknown() }),
  'scan.completed': z.looseObject({
    files: z.number().int(),
    manifests: z.number().int(),
    warnings: z.number().int(),
  }),
  'report.generated': z.looseObject({ formats: z.array(z.string()), paths: z.array(z.string()) }),
};

// ---- Agneay schemas (Zod 4): Logging, Reporting, State validation, Diagnosis ----
export const DataStatusSchema = z.enum(['available', 'unavailable', 'not_configured', 'not_attempted']);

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

export const WorkflowKindSchema = z.enum(['tech_debt', 'pr_monitoring', 'flaky_tests', 'dependencies']);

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
    mainBranch: z.union([QualityGateResultSchema, z.object({ status: z.literal('unavailable') })]),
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
  sections: z.record(z.string(), DataStatusSchema),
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
  taskId: WorkItemIdSchema.optional(),
  agentId: AgentIdSchema.optional(),
  component: z.string().min(1),
  event: EventTypeSchema.optional(),
  operation: z.string().optional(),
  status: z.string().optional(),
  durationMs: z.number().nonnegative().optional(),
  msg: z.string(),
  error: NightGuardErrorSchema.optional(),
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
  resumedFrom: z.array(z.object({ checkpointId: z.string(), at: ISODateTimeSchema })).optional(),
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
  tasks: z.record(z.string(), TaskSchema),
  agents: z.record(z.string(), AgentStatusRecordSchema),
  plans: z.record(z.string(), z.unknown()),
  issues: z.record(z.string(), z.unknown()),
  discoveries: z.record(z.string(), DiscoveryCycleSchema).optional(),
  verifications: z.record(z.string(), z.unknown()).optional(),
  recoveries: z.array(RecoveryRecordSchema).optional(),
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
