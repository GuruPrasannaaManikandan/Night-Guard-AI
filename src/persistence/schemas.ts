/**
 * Structural guard for persisted RunState (doc 03 §3.2: zod-validate before every atomic write).
 * Tasks are validated with the shared TaskSchema; sub-objects owned by other modules are checked loosely
 * (looseObject) so their owners can evolve them without breaking persistence.
 */
import { z } from 'zod';
import { TaskSchema } from '../contracts/schemas.js';

const loose = z.looseObject({});
export const RunStateSchema = z
  .looseObject({
    schemaVersion: z.number().int(),
    session: z.looseObject({
      runId: z.string(),
      state: z.string(),
      baseSha: z.string(),
      startedAt: z.string(),
    }),
    workflows: z.array(loose),
    tasks: z.record(z.string(), TaskSchema),
    agents: z.record(z.string(), loose),
    plans: z.record(z.string(), loose),
    issues: z.record(z.string(), loose),
    discoveries: z.record(z.string(), loose),
    lastCheckpointSeq: z.number().int().min(0),
    updatedAt: z.string(),
  })
  .superRefine((s, ctx) => {
    for (const [k, t] of Object.entries(s.tasks)) {
      if (k !== t.taskId) ctx.addIssue({ code: 'custom', message: `tasks key ${k} != taskId ${t.taskId}` });
    }
  });
