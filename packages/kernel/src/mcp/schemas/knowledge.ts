import { z } from 'zod';
import {
  BACKEND_SCHEMA, CLAIM_KIND_SCHEMA, CONFOUNDER_SCHEMA, EXP_CATEGORY_SCHEMA,
  ROLE_CATEGORY_MEMBER_SCHEMA, str, strArr, type McpToolSchemaSpec,
} from './shared';

export const KNOWLEDGE_TOOL_SPECS: readonly McpToolSchemaSpec[] = [
  {
    name: 'experience_search',
    description: 'Search workspace experiences (lead: seatHandle="*" for all).',
    auth: 'any',
    schema: z.object({
      query: str().optional(),
      scope: z.enum(['all', 'shared', 'seat']).optional(),
      seatHandle: str().optional(),
      category: EXP_CATEGORY_SCHEMA.optional(),
      currentTaskOnly: z.boolean().optional(),
      sourceTaskId: str().optional(),
      includeExpired: z.boolean().optional(),
      limit: z.number().int().min(1).max(50).optional(),
      offset: z.number().int().min(0).optional(),
    }),
  },
  {
    name: 'experience_get',
    description: 'Read workspace experience entries by ID.',
    auth: 'any',
    schema: z.object({
      ids: strArr().min(1).max(10),
    }),
  },
  {
    name: 'experience_record',
    description: 'Create/update/expire experience (member: own; lead: any/reassign).',
    auth: 'any',
    schema: z.object({
      action: z.enum(['create', 'update', 'expire']),
      scope: z.enum(['seat', 'shared']).optional(),
      seatHandle: str().optional(),
      entryId: str().optional(),
      category: EXP_CATEGORY_SCHEMA.optional(),
      title: str().max(60).optional(),
      detail: str().max(600).optional(),
      paths: strArr().max(10).optional(),
    }),
  },
  {
    name: 'experience_promote',
    description: 'Promote a seat experience entry to workspace shared scope.',
    auth: 'lead',
    schema: z.object({
      entryId: str(),
    }),
  },
  {
    name: 'submit_field_records',
    description: 'Submit empirical model behavior records for substantive member segments (never evaluate lead; no paths/project names/secrets).',
    auth: 'lead',
    schema: z.object({
      records: z.array(z.object({
        seatHandle: str(),
        summary: str().max(160).describe('Concrete model observation <= 160 chars; no paths, project names or secrets.'),
        segmentId: str().optional(),
        roleCategory: ROLE_CATEGORY_MEMBER_SCHEMA.optional(),
        confounders: z.array(CONFOUNDER_SCHEMA).optional(),
      })).min(1).max(12),
    }),
  },
  {
    name: 'revoke_field_records',
    description: 'Revoke empirical model records by recordIds, seatHandle, or taskId.',
    auth: 'lead',
    schema: z.object({
      recordIds: strArr().optional(),
      seatHandle: str().optional(),
      taskId: str().optional(),
      reason: str().optional(),
    }),
  },
  {
    name: 'propose_profile_update',
    description: 'Add/update/promote/archive model profile claims (<= 60 chars, citing member records; stable needs 2+ tasks).',
    auth: 'lead',
    schema: z.object({
      profileKey: str().optional(),
      backend: BACKEND_SCHEMA.optional(),
      modelId: str().optional(),
      rationale: str(),
      ops: z.array(z.object({
        op: z.enum(['add', 'update', 'promote', 'archive']),
        claimId: str().optional(),
        kind: CLAIM_KIND_SCHEMA.optional(),
        text: str().max(60).optional(),
        evidenceRecordIds: strArr().optional(),
        promote: z.boolean().optional(),
      })).min(1).max(8),
    }),
  },
  {
    name: 'talent_profile_get',
    description: 'List model profiles (omit model) or read one profile with claims & evidence.',
    auth: 'lead',
    schema: z.object({
      profileKey: str().optional(),
      backend: BACKEND_SCHEMA.optional(),
      modelId: str().optional(),
      recordLimit: z.number().int().min(1).max(50).optional(),
      recordIds: strArr().max(20).optional(),
    }),
  },
];
