import { z } from 'zod';
import { ACCESS_SCHEMA, BACKEND_SCHEMA, EFFORT_SCHEMA, MEMBER_ROLE_CATEGORY_SCHEMA, defineMcpTool, str, strArr } from './shared';

const staffingCharterSchema = z.object({
  responsibility: str(),
  deliverables: strArr().optional(),
  ownedPaths: strArr().optional(),
  forbidden: strArr().optional(),
  autoApproveCommands: strArr().optional(),
});

const staffingRowSchema = z.object({
  handle: str().describe('简洁中文名（仅用户指定英文时用英文）'),
  roleCategory: MEMBER_ROLE_CATEGORY_SCHEMA.optional(),
  charter: staffingCharterSchema,
  model: z.object({
    backend: BACKEND_SCHEMA,
    modelId: str(),
    effort: str().nullable().optional(),
  }),
  access: ACCESS_SCHEMA,
  checks: strArr().optional(),
  ephemeral: z.boolean().describe('Task-only temporary seat.').optional(),
});

/** Validates `effort` against the known tiers and fills omitted lists/effort, so the output is a `StaffingRow`. */
const staffingRowRuntimeSchema = z.object({
  handle: str(),
  roleCategory: MEMBER_ROLE_CATEGORY_SCHEMA.optional(),
  charter: z.object({
    responsibility: str(),
    deliverables: strArr().default([]),
    ownedPaths: strArr().default([]),
    forbidden: strArr().default([]),
    autoApproveCommands: strArr().default([]),
  }),
  model: z.object({
    backend: BACKEND_SCHEMA,
    modelId: str(),
    effort: EFFORT_SCHEMA.nullable().default(null),
  }),
  access: ACCESS_SCHEMA,
  checks: strArr().default([]),
  ephemeral: z.boolean().optional(),
});

export const STAFFING_TOOL_SPECS = [
  defineMcpTool({
    name: 'propose_staffing',
    description:
      "Hire seats immediately unless quota requires user confirmation. Pick models per check_resources staffingGuide; omit effort to auto-pick a low/medium tier; ephemeral=true for one-off scouts. To change an existing seat's model use switch_model, not a same-name hire.",
    auth: 'lead',
    schema: z.object({
      rationale: str().optional(),
      rows: z.array(staffingRowSchema).min(1),
    }),
    runtimeSchema: z.object({
      rationale: str().optional(),
      rows: z.array(staffingRowRuntimeSchema).min(1),
    }),
  }),
  defineMcpTool({
    name: 'dismiss',
    description: 'Remove a member from this task only (preserves workspace roster).',
    auth: 'lead',
    schema: z.object({
      seatHandle: str(),
      discardUnmergedWork: z.boolean().optional(),
      scope: z.enum(['task']).optional(),
    }),
    runtimeSchema: z.object({
      seatHandle: str(),
      discardUnmergedWork: z.boolean().optional(),
      scope: z
        .literal('task', {
          error: 'dismiss 仅支持将成员移出本任务（scope="task"）',
        })
        .optional(),
    }),
  }),
  defineMcpTool({
    name: 'switch_model',
    description:
      "Switch an idle seat's model for this task only. assign takes no model: switch first, then assign. Pass effort explicitly (omitted = null); for antigravity use the base model ID and a supported effort from check_resources. No automatic cross-backend fallback.",
    auth: 'lead',
    schema: z.object({
      seatHandle: str(),
      backend: BACKEND_SCHEMA,
      modelId: str(),
      effort: str().nullable().optional(),
    }),
    runtimeSchema: z.object({
      seatHandle: str(),
      backend: BACKEND_SCHEMA,
      modelId: str(),
      effort: EFFORT_SCHEMA.nullable().optional(),
    }),
  }),
];
