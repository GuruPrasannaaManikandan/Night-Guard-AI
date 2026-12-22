/**
 * HandoffManager — F41 Agent Communication and F42 Task Handoffs (doc 01 §4.4).
 *
 * send():    build envelope (ULID, sentAt) → zod-validate (AgentMessageSchema + per-recipient payload
 *            schema) → correlationId must belong to an open execution → `agent.message` event.
 *            Invalid ⇒ `agent.message_rejected` + AGENT_MESSAGE_INVALID; nothing advances.
 * handoff(): validate → StateStore.writeArtifact(stage-outputs/<executionId>.json) → `task.handoff`
 *            → checkpoint(task_transition). Any failure ⇒ `task.handoff_failed` + HANDOFF_FAILED; the task's
 *            state is never touched here, so it stays in its prior state (never `accepted`).
 * ack():     `ack` message once the receiving stage has started.
 */
import { ulid } from 'ulid';
import { z } from 'zod';
import type { AgentId, NightGuardError, Result, RunId, WorkItemId } from '../contracts/common.js';
import type { EventBus } from '../contracts/events.js';
import type { AgentMessage } from '../contracts/orchestration.js';
import type { StateStore } from '../contracts/persistence.js';
import { AgentMessageSchema } from '../contracts/schemas.js';
import { fail, makeError, ok } from '../core/errors.js';

const C = 'orchestration/HandoffManager';

export interface HandoffRecord {
  taskId: WorkItemId;
  from: AgentId;
  to: AgentId;
  messageId: string;
  outputRef: string;
  via: 'omega' | 'host';
  acceptedAt: string;
}

/** Required shape of a `stage_output` payload by recipient (extra fields allowed). */
export const STAGE_PAYLOAD_SCHEMAS: Partial<Record<AgentId, z.ZodType>> = {
  planner: z.looseObject({
    context: z.looseObject({ repositoryId: z.string(), rootPath: z.string() }),
    branches: z.looseObject({ defaultBranch: z.string(), defaultBranchSha: z.string() }),
    scan: z.looseObject({ files: z.array(z.unknown()) }),
  }),
  repair: z.looseObject({
    plan: z.looseObject({ planId: z.string(), taskId: z.string(), files: z.array(z.string()) }),
  }),
  verifier: z.looseObject({
    execution: z.looseObject({ executionId: z.string(), taskId: z.string(), status: z.string() }),
  }),
  reporter: z.looseObject({}),
};

export type OutgoingMessage<P> = Omit<AgentMessage<P>, 'messageId' | 'sentAt'>;

export class HandoffManager {
  private readonly open = new Set<string>();
  constructor(
    private readonly deps: {
      runId: RunId;
      bus: EventBus;
      store: Pick<StateStore, 'writeArtifact' | 'writeCheckpoint'>;
      now?: () => Date;
    },
  ) {}

  /** Registers an execution so messages correlated to it are accepted. */
  openExecution(executionId: string): void {
    this.open.add(executionId);
  }
  closeExecution(executionId: string): void {
    this.open.delete(executionId);
  }

  async send<P>(msg: OutgoingMessage<P>): Promise<Result<AgentMessage<P>>> {
    const full: AgentMessage<P> = { ...msg, messageId: ulid(), sentAt: this.now() };
    const problem = this.validate(full);
    if (problem) return this.reject(full, problem);
    await this.deps.bus.emit({
      runId: full.runId,
      type: 'agent.message',
      taskId: full.taskId,
      agentId: full.from,
      executionId: full.correlationId,
      status: 'info',
      data: {
        messageId: full.messageId,
        from: full.from,
        to: full.to,
        type: full.type,
        correlationId: full.correlationId,
      },
    });
    return ok(full);
  }

  async handoff(output: AgentMessage, via: 'omega' | 'host' = 'host'): Promise<Result<HandoffRecord>> {
    const { from, to } = output;
    const problem =
      output.type !== 'stage_output'
        ? `handoff needs a stage_output, got ${output.type}`
        : this.validate(output);
    if (problem) {
      return this.handoffFailed(
        output,
        makeError('HANDOFF_FAILED', problem, C, 'handoff', { runId: output.runId }),
      );
    }
    const rel = `stage-outputs/${output.correlationId}.json`;
    let outputRef: string;
    try {
      const written = await this.deps.store.writeArtifact(output.runId, rel, output);
      if (!written.ok)
        return this.handoffFailed(output, this.wrap(written.error, 'stage output could not be persisted'));
      outputRef = written.value;
    } catch (err) {
      return this.handoffFailed(
        output,
        this.wrap(undefined, `stage output could not be persisted: ${String(err)}`),
      );
    }
    const record: HandoffRecord = {
      taskId: output.taskId,
      from,
      to,
      messageId: output.messageId,
      outputRef,
      via,
      acceptedAt: this.now(),
    };
    await this.deps.bus.emit({
      runId: output.runId,
      type: 'task.handoff',
      taskId: output.taskId,
      agentId: from,
      executionId: output.correlationId,
      status: 'succeeded',
      data: { from, to, outputRef, messageId: output.messageId, via },
    });
    const cp = await this.deps.store.writeCheckpoint(output.runId, 'task_transition');
    if (!cp.ok) return this.handoffFailed(output, this.wrap(cp.error, 'checkpoint after handoff failed'));
    return ok(record);
  }

  /** The receiving stage started: acknowledge the handoff (doc 01 §3.6). */
  async ack(record: HandoffRecord, runId: RunId, receiverExecutionId: string): Promise<Result<AgentMessage>> {
    this.openExecution(receiverExecutionId);
    return this.send({
      runId,
      taskId: record.taskId,
      correlationId: receiverExecutionId,
      from: record.to,
      to: record.from,
      type: 'ack',
      payload: { messageId: record.messageId, outputRef: record.outputRef },
    });
  }

  private validate(m: AgentMessage): string | null {
    const env = AgentMessageSchema.safeParse(m);
    if (!env.success)
      return `invalid envelope: ${env.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`;
    if (m.runId !== this.deps.runId) return `message for run ${m.runId} sent to run ${this.deps.runId}`;
    if (!this.open.has(m.correlationId)) return `unknown correlationId ${m.correlationId}`;
    if (!m.correlationId.startsWith(`x-${m.taskId}-`))
      return 'correlationId does not belong to the message taskId';
    if (m.type === 'stage_output') {
      const schema = STAGE_PAYLOAD_SCHEMAS[m.to];
      if (schema) {
        const p = schema.safeParse(m.payload);
        if (!p.success)
          return `payload for ${m.to} invalid: ${p.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`;
      }
    }
    return null;
  }

  private async reject<P>(m: AgentMessage<P>, reason: string): Promise<Result<AgentMessage<P>>> {
    const error = makeError('AGENT_MESSAGE_INVALID', reason, C, 'send', { runId: this.deps.runId });
    await this.deps.bus.emit({
      runId: this.deps.runId,
      type: 'agent.message_rejected',
      ...(typeof m.taskId === 'string' && m.taskId ? { taskId: m.taskId } : {}),
      status: 'failed',
      error,
      data: { reason, from: m.from, to: m.to, type: m.type, correlationId: m.correlationId },
    });
    return fail(error);
  }

  private async handoffFailed(m: AgentMessage, error: NightGuardError): Promise<Result<HandoffRecord>> {
    await this.deps.bus.emit({
      runId: this.deps.runId,
      type: 'task.handoff_failed',
      taskId: m.taskId,
      agentId: m.from,
      executionId: m.correlationId,
      status: 'failed',
      error,
      data: { from: m.from, to: m.to },
    });
    return fail(error);
  }

  private wrap(cause: NightGuardError | undefined, msg: string): NightGuardError {
    return makeError('HANDOFF_FAILED', cause ? `${msg}: ${cause.code} ${cause.message}` : msg, C, 'handoff', {
      runId: this.deps.runId,
      ...(cause ? { details: { cause: cause.code } } : {}),
    });
  }

  private now(): string {
    return (this.deps.now ?? (() => new Date()))().toISOString();
  }
}
