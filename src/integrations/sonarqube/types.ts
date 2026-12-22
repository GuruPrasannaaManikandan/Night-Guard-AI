/** Raw SonarQube Cloud Web API v1 responses (doc 02 §2). Loose: unknown fields are ignored, never guessed. */
import { z } from 'zod';

export const RawIssueSchema = z.looseObject({
  key: z.string().min(1),
  rule: z.string().min(1),
  type: z.string().optional(),
  severity: z.string().optional(),
  impacts: z.array(z.looseObject({ softwareQuality: z.string(), severity: z.string() })).optional(),
  component: z.string(),
  line: z.number().int().optional(),
  textRange: z
    .looseObject({
      startLine: z.number(),
      endLine: z.number(),
      startOffset: z.number(),
      endOffset: z.number(),
    })
    .optional(),
  message: z.string().default(''),
  status: z.string().default(''),
  effort: z.string().optional(),
  tags: z.array(z.string()).default([]),
  creationDate: z.string().optional(),
  updateDate: z.string().optional(),
});
export type RawIssue = z.infer<typeof RawIssueSchema>;

export const IssuesSearchSchema = z.looseObject({
  total: z.number().int().optional(),
  paging: z.looseObject({ total: z.number().int() }).optional(),
  issues: z.array(RawIssueSchema),
  components: z.array(z.looseObject({ key: z.string(), path: z.string().optional() })).optional(),
});
export const ValidateSchema = z.looseObject({ valid: z.boolean() });
export const ComponentShowSchema = z.looseObject({
  component: z.looseObject({
    key: z.string(),
    name: z.string(),
    organization: z.string().optional(),
    visibility: z.string().optional(),
  }),
});
export const RuleShowSchema = z.looseObject({
  rule: z.looseObject({
    key: z.string(),
    name: z.string().default(''),
    htmlDesc: z.string().optional(),
    mdDesc: z.string().optional(),
    descriptionSections: z.array(z.looseObject({ content: z.string() })).optional(),
  }),
});
export const CeTaskSchema = z.looseObject({
  task: z.looseObject({
    status: z.enum(['PENDING', 'IN_PROGRESS', 'SUCCESS', 'FAILED', 'CANCELED']),
    analysisId: z.string().optional(),
  }),
});
export const BranchListSchema = z.looseObject({
  branches: z.array(z.looseObject({ name: z.string(), type: z.string().optional() })),
});
export const SettingsSchema = z.looseObject({
  settings: z.array(z.looseObject({ key: z.string(), value: z.string().optional() })),
});
export const ProjectStatusSchema = z.looseObject({
  projectStatus: z.looseObject({
    status: z.string(),
    conditions: z
      .array(
        z.looseObject({
          metricKey: z.string(),
          status: z.string(),
          actualValue: z.string().optional(),
          errorThreshold: z.string().optional(),
        }),
      )
      .optional(),
  }),
});
export type RawProjectStatus = z.infer<typeof ProjectStatusSchema>['projectStatus'];
