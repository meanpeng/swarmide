import { ATTENTION_BATCH_LIMIT } from '@swarmide/shared';
import { z } from 'zod';
import { absPathSchema, boardSeqSchema, modelRefSchema, permissionSchema, taskIdSchema } from './shared';

export const TASK_RPC_SCHEMAS = {
  'kernel/hello': z.object({
    uiVersion: z.string(),
    contractVersion: z.string(),
  }),
  'task/list': z
    .object({
      query: z.string().optional(),
      includeArchived: z.boolean().optional(),
    })
    .optional()
    .transform((v) => v ?? {}),
  'task/create': z.object({
    title: z.string().optional(),
    projectDir: absPathSchema.nullable(),
    lead: modelRefSchema,
    permission: permissionSchema,
    isolatedWorktree: z.boolean().optional(),
  }),
  'attention/batch': z.object({ taskIds: z.array(taskIdSchema).min(1).max(ATTENTION_BATCH_LIMIT) }),
  'task/get': z.object({
    taskId: taskIdSchema,
  }),
  'task/metrics': z.object({ taskId: taskIdSchema }),
  'task/rename': z.object({
    taskId: taskIdSchema,
    title: z.string(),
  }),
  'task/unarchive': z.object({
    taskId: taskIdSchema,
  }),
  'task/archive': z.object({
    taskId: taskIdSchema,
  }),
  'checkpoint/get': z.object({
    taskId: taskIdSchema,
    turnSeq: boardSeqSchema,
  }),
  'checkpoint/rollback': z.object({
    taskId: taskIdSchema,
    turnSeq: boardSeqSchema,
    mode: z.enum(['restore_files', 'keep_changes']),
    confirmed: z.literal(true, { error: '请先确认后再回退' }),
    expectedStateToken: z.string().optional(),
  }),
  'checkpoint/fork': z.object({
    taskId: taskIdSchema,
    turnSeq: boardSeqSchema,
    phase: z.enum(['before', 'after']),
  }),
} as const;
