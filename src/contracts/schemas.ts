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
  // Chetan (doc 02)
  'sonar.issues_retrieved': z.looseObject({ total: z.number(), fetched: z.number(), complete: z.boolean() }),
  'plan.created': z.looseObject({ planId: z.string(), risk: z.looseObject({ level: z.string() }) }),
  'tirion.started': z.looseObject({ executionId: z.string() }),
  'tirion.finished': z.looseObject({
    executionId: z.string(),
    exitCode: z.number().nullable(),
    classification: z.string().nullable(),
    changedFiles: z.array(z.string()),
  }),
};
