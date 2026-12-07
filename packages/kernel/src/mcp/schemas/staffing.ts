import { z } from 'zod';
import {
  ACCESS_SCHEMA, BACKEND_SCHEMA, EFFORT_SCHEMA, PERMISSION_SCHEMA, REVISE_PERMISSION_SCHEMA, str, strArr,
  type McpToolSchemaSpec,
} from './shared';

const staffingCharterSchema = z.object({
  responsibility: str(),
  deliverables: strArr().optional(),
  ownedPaths: strArr().optional(),
  forbidden: strArr().optional(),
  autoApproveCommands: strArr().optional(),
});

const staffingRowSchema = z.object({
  handle: str().describe('简洁中文名（仅用户指定英文时用英文）'),
  charter: staffingCharterSchema,
  model: z.object({
    backend: BACKEND_SCHEMA,
    modelId: str(),
    effort: str().nullable().optional(),
  }),
  permission: PERMISSION_SCHEMA,
  access: ACCESS_SCHEMA,
  checks: strArr().optional(),
  candidateId: str().nullable().optional(),
  ephemeral: z.boolean().describe('Task-only temporary seat.').optional(),
});

const staffingRowRuntimeSchema = z.object({
  handle: str(),
  charter: staffingCharterSchema,
  model: z.object({
    backend: BACKEND_SCHEMA,
    modelId: str(),
    effort: EFFORT_SCHEMA.nullable().optional(),
  }),
  permission: PERMISSION_SCHEMA,
  access: ACCESS_SCHEMA,
  checks: strArr().optional(),
  candidateId: str().nullable().optional(),
  ephemeral: z.boolean().optional(),
});

const reviseChangeSchema = z.object({
  seat: str(),
  patch: z.object({
    charter: z.object({
      responsibility: str().optional(),
      deliverables: strArr().optional(),
      ownedPaths: strArr().optional(),
      forbidden: strArr().optional(),
      autoApproveCommands: strArr().optional(),
    }).optional(),
    permission: REVISE_PERMISSION_SCHEMA.optional(),
    checks: strArr().optional(),
    model: z.object({
      backend: BACKEND_SCHEMA,
      modelId: str(),
      effort: str().nullable().optional(),
    }).optional(),
    ephemeral: z.boolean().optional(),
  }).optional(),
  dismiss: z.object({
    discardUnmergedWork: z.boolean().optional(),
    mergeInto: str().optional(),
  }).optional(),
});

export const STAFFING_TOOL_SPECS: readonly McpToolSchemaSpec[] = [
  {
    name: 'request_staff',
    description: 'Ask the lead to hire additional staff.',
    auth: 'any',
    schema: z.object({
      reason: str(),
      suggestedRole: str().optional(),
    }),
  },
  {
    name: 'propose_staffing',
    description: 'Propose seats to hire (applies immediately in lead full-access; else awaits user approval).',
    auth: 'lead',
    schema: z.object({
      rationale: str().optional(),
      rows: z.array(staffingRowSchema).min(1),
    }),
    runtimeSchema: z.object({
      rationale: str().optional(),
      rows: z.array(staffingRowRuntimeSchema).min(1),
    }),
  },
  {
    name: 'retry_seat',
    description: 'Full-access lead: retry a failed member.',
    auth: 'leadFullAccess',
    schema: z.object({
      seatHandle: str(),
    }),
  },
  {
    name: 'dismiss',
    description: 'Remove a member from this task only (preserves workspace roster; use revise_roster for workspace changes).',
    auth: 'lead',
    schema: z.object({
      seatHandle: str(),
      discardUnmergedWork: z.boolean().optional(),
      scope: z.enum(['task']).optional(),
    }),
    runtimeSchema: z.object({
      seatHandle: str(),
      discardUnmergedWork: z.boolean().optional(),
      scope: z.literal('task', {
        error: 'dismiss 仅支持将成员移出本任务（scope="task"）；彻底移出工作区花名册或合并成员请使用 revise_roster',
      }).optional(),
    }),
  },
  {
    name: 'rename_seat',
    description: 'Rename a seat handle in place and migrate its roster entry and seat experiences.',
    auth: 'lead',
    schema: z.object({
      seatHandle: str(),
      newHandle: str(),
    }),
  },
  {
    name: 'revise_roster',
    description: 'Batch-revise active members (charter, non-full_access permission, checks, model, promote ephemeral) or permanently dismiss/merge.',
    auth: 'lead',
    schema: z.object({
      rationale: str(),
      changes: z.array(reviseChangeSchema).min(1).max(12),
    }),
    // Let `parseReviseRosterArgs` preserve domain-specific Chinese messages for access/full_access/effort guards.
    runtimeSchema: z.object({
      rationale: str(),
      changes: z.array(z.unknown()),
    }),
  },
  {
    name: 'switch_model',
    description: 'Switch a seat model explicitly (no automatic cross-backend fallback).',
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
  },
];
