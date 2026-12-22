/**
 * EventBus — INTEGRATION_MATRIX §7.9, pipeline per review decision D9:
 *   validate (runId, type, and `data` against EventDataSchemas[type], D10) → build (eventId ULID, ts) → redact data/error (Agneay's Redactor) →
 *   StateStore.appendEvent (assigns seq, persists to events.jsonl) → notify subscribers.
 * A throwing subscriber never fails the emit; its error goes to `onSubscriberError`.
 * Persistence failures are NOT swallowed: emit rejects, so callers cannot report work that was never recorded.
 */
import { ulid } from 'ulid';
import type { EventBus, EventInput, ExecutionEvent } from '../contracts/events.js';
import type { StateStore } from '../contracts/persistence.js';
import { EventDataSchemas, EventTypeSchema, RunIdSchema } from '../contracts/schemas.js';
import { NightGuardFailure, makeError } from '../core/errors.js';
import type { Redactor } from './ports.js';

export interface EventBusOptions {
  store: Pick<StateStore, 'appendEvent'>;
  redactor: Redactor;
  onSubscriberError?: (err: unknown, event: ExecutionEvent) => void;
  now?: () => Date;
}

export class DefaultEventBus implements EventBus {
  private readonly subscribers = new Set<(e: ExecutionEvent) => void>();
  private readonly store: Pick<StateStore, 'appendEvent'>;
  private readonly redactor: Redactor;
  private readonly onSubscriberError: (err: unknown, event: ExecutionEvent) => void;
  private readonly now: () => Date;

  constructor(opts: EventBusOptions) {
    this.store = opts.store;
    this.redactor = opts.redactor;
    this.onSubscriberError = opts.onSubscriberError ?? (() => undefined);
    this.now = opts.now ?? (() => new Date());
  }

  async emit(input: EventInput): Promise<ExecutionEvent> {
    if (!RunIdSchema.safeParse(input.runId).success) {
      throw new NightGuardFailure(
        makeError(
          'AGENT_MESSAGE_INVALID',
          `event ${String(input.type)} has no valid runId`,
          'orchestration/EventBus',
          'emit',
        ),
      );
    }
    if (!EventTypeSchema.safeParse(input.type).success) {
      throw new NightGuardFailure(
        makeError(
          'AGENT_MESSAGE_INVALID',
          `unknown event type ${String(input.type)}`,
          'orchestration/EventBus',
          'emit',
        ),
      );
    }
    const dataSchema = EventDataSchemas[input.type];
    if (dataSchema) {
      const parsed = dataSchema.safeParse(input.data);
      if (!parsed.success) {
        throw new NightGuardFailure(
          makeError(
            'AGENT_MESSAGE_INVALID',
            `event ${input.type} data does not match its schema: ${parsed.error.issues
              .map((i) => `${i.path.join('.') || '(data)'} ${i.message}`)
              .join('; ')}`,
            'orchestration/EventBus',
            'emit',
            { runId: input.runId, details: { type: input.type } },
          ),
        );
      }
    }
    const draft: ExecutionEvent = {
      ...input,
      eventId: ulid(),
      seq: 0, // assigned by StateStore.appendEvent
      ts: this.now().toISOString(),
      data: this.redactValue(input.data) as Record<string, unknown>,
    };
    if (input.error) draft.error = { ...input.error, message: this.redactor.redact(input.error.message) };
    const stored = await this.store.appendEvent(draft);
    for (const fn of [...this.subscribers]) {
      try {
        fn(stored);
      } catch (err) {
        this.onSubscriberError(err, stored);
      }
    }
    return stored;
  }

  subscribe(fn: (e: ExecutionEvent) => void): () => void {
    this.subscribers.add(fn);
    return () => {
      this.subscribers.delete(fn);
    };
  }

  private redactValue(v: unknown, depth = 0): unknown {
    if (depth > 20) return '[TRUNCATED]';
    if (typeof v === 'string') return this.redactor.redact(v);
    if (Array.isArray(v)) return v.map((x) => this.redactValue(x, depth + 1));
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) out[k] = this.redactValue(x, depth + 1);
      return out;
    }
    return v;
  }
}
