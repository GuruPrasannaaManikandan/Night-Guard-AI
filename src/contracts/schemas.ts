import { z } from 'zod';
// Structural guard for persisted state. Sub-objects owned by other modules are validated
// loosely (passthrough) so their owners can tighten them without breaking persistence.
const TaskSchema = z.object({
  taskId: z.string().regex(/^t-[0-9a-f]{16}$/),
  runId: z.string(), kind: z.string(), issueId: z.string(), title: z.string(),
  state: z.enum(['queued', 'assigned', 'running', 'verifying', 'accepted', 'rejected', 'failed',
    'interrupted', 'retry_pending', 'awaiting_human_review', 'skipped', 'cancelled']),
  stage: z.string(), attempt: z.number().int().min(1), maxAttempts: z.number().int().min(1).max(5),
}).passthrough();
export const RunStateSchema = z.object({
  schemaVersion: z.number().int(),
  session: z.object({ runId: z.string(), state: z.string(), baseSha: z.string(), startedAt: z.string() }).passthrough(),
  workflows: z.array(z.object({}).passthrough()),
  tasks: z.record(z.string(), TaskSchema),
  agents: z.record(z.string(), z.object({}).passthrough()),
  plans: z.record(z.string(), z.object({}).passthrough()),
  issues: z.record(z.string(), z.object({}).passthrough()),
  verifications: z.record(z.string(), z.object({ decision: z.enum(['accepted', 'rejected']) }).passthrough()).optional(),
  recoveries: z.array(z.object({}).passthrough()).optional(),
  lastCheckpointSeq: z.number().int().min(0),
  updatedAt: z.string(),
}).superRefine((s, ctx) => {
  for (const [k, t] of Object.entries(s.tasks)) {
    if (k !== t.taskId) ctx.addIssue({ code: 'custom', message: `tasks key ${k} != taskId ${t.taskId}` });
  }
});
