/** Runtime schema of the RepairPlan contract (matrix §7.5), checked before a plan leaves the planner. */
import { z } from 'zod';
import { ISODateTimeSchema, TaskIdSchema, TaskKindSchema } from '../contracts/schemas.js';

const Requirement = z.enum(['required', 'optional', 'skip']);
export const RepairPlanSchema = z.object({
  planId: z.string().startsWith('p-t-'),
  taskId: TaskIdSchema,
  issueId: z.string().min(1),
  kind: TaskKindSchema,
  objective: z.string().min(1),
  files: z.array(z.string().min(1)).min(1),
  contextSnippets: z
    .array(
      z.object({
        path: z.string(),
        startLine: z.number().int().min(1),
        endLine: z.number().int().min(1),
        text: z.string(),
      }),
    )
    .min(1),
  ruleDescription: z.string().optional(),
  constraints: z.array(z.string()).min(1),
  expectedOutcome: z.string().min(1),
  risk: z.object({
    issueId: z.string(),
    level: z.enum(['low', 'medium']),
    repairable: z.literal(true),
    factors: z
      .array(
        z.object({
          name: z.string(),
          value: z.union([z.string(), z.number(), z.boolean()]),
          effect: z.enum(['raises', 'lowers', 'blocks']),
        }),
      )
      .min(1),
    explanation: z.string().min(1),
    assessedAt: ISODateTimeSchema,
  }),
  verification: z.object({
    build: Requirement,
    unitTests: Requirement,
    regression: Requirement,
    staticAnalysis: z.literal('required'),
    qualityGate: z.literal('required'),
    issueResolved: z.literal('required'),
  }),
  createdAt: ISODateTimeSchema,
});
