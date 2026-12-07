import { z } from 'zod';
import {
  absPathSchema, boardSeqSchema, emptyParamsSchema, experienceCategorySchema, experienceIdSchema,
  experienceScopeSchema, experienceStatusSchema, fieldRecordConfounderSchema, fieldRecordIdSchema,
  fieldRecordStatusSchema, roleCategorySchema, seatIdSchema, taskIdSchema,
} from './shared';

export const KNOWLEDGE_RPC_SCHEMAS = {
  'talent/list': emptyParamsSchema,
  'fieldRecord/list': z.object({
    status: z.union([fieldRecordStatusSchema, z.literal('all')]).optional(),
    taskId: taskIdSchema.optional(),
    profileKey: z.string().optional(),
  }).optional().transform((v) => v ?? {}),
  'fieldRecord/confirm': z.object({
    id: fieldRecordIdSchema,
    edits: z.object({ summary: z.string().optional() }).optional(),
  }),
  'fieldRecord/decideBatch': z.object({
    taskId: taskIdSchema,
    gateSeq: boardSeqSchema,
    decision: z.enum(['confirm_all', 'ignore_all']).optional(),
    items: z.array(z.object({
      recordId: fieldRecordIdSchema,
      action: z.enum(['confirm', 'ignore']),
      summary: z.string().optional(),
    })).optional(),
    expectedDrafts: z.array(z.object({
      recordId: fieldRecordIdSchema,
      summary: z.string(),
    })).optional(),
  }),
  'fieldRecord/revoke': z.object({
    recordIds: z.array(fieldRecordIdSchema).optional(),
    taskId: taskIdSchema.optional(),
    reason: z.string().optional(),
  }).optional().transform((v) => v ?? {}),
  'fieldRecord/userCreate': z.object({
    taskId: taskIdSchema,
    seatId: seatIdSchema,
    summary: z.string(),
    roleCategory: roleCategorySchema.optional(),
    confounders: z.array(fieldRecordConfounderSchema).optional(),
    segmentId: z.string().optional(),
  }),
  'talent/profiles': emptyParamsSchema,
  'talent/profile': z.object({
    profileKey: z.string(),
  }),
  'talent/decideProfileProposal': z.object({
    taskId: taskIdSchema,
    gateSeq: boardSeqSchema,
    decision: z.enum(['approve', 'reject']),
  }),
  'talent/rollbackProfileRevision': z.object({
    profileKey: z.string(),
    rev: z.number().int(),
  }),
  'talent/resolveMirrorConflict': z.object({
    strategy: z.enum(['overwrite', 'import']),
  }),
  'experience/list': z.object({
    projectDir: absPathSchema,
    scope: experienceScopeSchema.optional(),
    seatHandle: z.string().nullable().optional(),
    status: z.union([experienceStatusSchema, z.literal('all')]).optional(),
    category: experienceCategorySchema.optional(),
    query: z.string().optional(),
    limit: z.number().optional(),
    offset: z.number().optional(),
  }),
  'experience/get': z.object({
    id: experienceIdSchema,
  }),
  'experience/create': z.object({
    projectDir: absPathSchema,
    scope: experienceScopeSchema,
    category: experienceCategorySchema,
    title: z.string(),
    detail: z.string(),
    seatHandle: z.string().nullable().optional(),
    paths: z.array(z.string()).optional(),
    pinned: z.boolean().optional(),
    sourceTaskId: taskIdSchema.nullable().optional(),
    sourceSeatHandle: z.string().nullable().optional(),
  }),
  'experience/update': z.object({
    id: experienceIdSchema,
    patch: z.object({
      category: experienceCategorySchema.optional(),
      title: z.string().optional(),
      detail: z.string().optional(),
      paths: z.array(z.string()).optional(),
      pinned: z.boolean().optional(),
      status: experienceStatusSchema.optional(),
    }),
  }),
  'experience/setPinned': z.object({
    id: experienceIdSchema,
    pinned: z.boolean(),
  }),
  'experience/setStatus': z.object({
    id: experienceIdSchema,
    status: experienceStatusSchema,
  }),
  'experience/delete': z.object({
    id: experienceIdSchema,
  }),
  'experience/promote': z.object({
    id: experienceIdSchema,
  }),
  'experience/undo': z.object({
    taskId: taskIdSchema,
    seq: boardSeqSchema,
  }),
  'experience/cleanup': z.object({
    projectDir: absPathSchema,
    scope: experienceScopeSchema.optional(),
    seatHandle: z.string().nullable().optional(),
    dryRun: z.boolean().optional(),
    pruneExpiredOlderThanDays: z.number().optional(),
    expectedPlanToken: z.string().optional(),
  }),
  'experience/export': z.object({
    projectDir: absPathSchema,
    targetSubdir: z.string().optional(),
  }),
} as const;
