import { z } from 'zod';
import {
  absPathSchema,
  boardSeqSchema,
  emptyParamsSchema,
  experienceCategorySchema,
  experienceIdSchema,
  experienceScopeSchema,
  experienceStatusSchema,
  memberIdSchema,
  taskIdSchema,
} from './shared';

export const KNOWLEDGE_RPC_SCHEMAS = {
  'model/scorecards': emptyParamsSchema,
  'experience/list': z.object({
    projectDir: absPathSchema,
    scope: experienceScopeSchema.optional(),
    seatHandle: z.string().nullable().optional(),
    memberId: memberIdSchema.nullable().optional(),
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
