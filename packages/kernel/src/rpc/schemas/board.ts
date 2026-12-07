import { z } from 'zod';
import {
  absPathSchema, boardSeqSchema, draftAttachmentSchema, draftMentionSchema,
  followUpModeSchema, queuedMessageIdSchema, seatIdSchema, taskIdSchema,
} from './shared';

const composerDraftFields = {
  taskId: taskIdSchema,
  text: z.string(),
  mentions: z.array(draftMentionSchema),
  focusSeatId: seatIdSchema.nullable(),
  attachments: z.array(draftAttachmentSchema).optional(),
  followUpMode: followUpModeSchema.optional(),
};

export const BOARD_RPC_SCHEMAS = {
  'board/page': z.object({
    taskId: taskIdSchema,
    beforeSeq: boardSeqSchema.optional(),
    limit: z.number(),
  }),
  'turn/steps': z.object({
    taskId: taskIdSchema,
    kernelTurnId: z.string().regex(/^kt_[\w-]+$/),
  }),
  'turn/summaries': z.object({
    taskId: taskIdSchema,
    kernelTurnIds: z.array(z.string().regex(/^kt_[\w-]+$/)).max(200).optional(),
    fromSeq: boardSeqSchema.optional(),
    toSeq: boardSeqSchema.optional(),
  }),
  'composer/mentionCandidates': z.object({
    taskId: taskIdSchema,
  }),
  'composer/workspaceMentionCandidates': z.object({
    projectDir: absPathSchema,
  }),
  'composer/previewRoute': z.object(composerDraftFields),
  'composer/send': z.object({
    ...composerDraftFields,
    clientMessageId: z.string(),
  }),
  'queue/list': z.object({
    taskId: taskIdSchema,
  }),
  'queue/update': z.object({
    taskId: taskIdSchema,
    queueId: queuedMessageIdSchema,
    text: z.string(),
    mentions: z.array(draftMentionSchema),
    attachments: z.array(draftAttachmentSchema).optional(),
  }),
  'queue/remove': z.object({
    taskId: taskIdSchema,
    queueId: queuedMessageIdSchema,
  }),
  'queue/sendNow': z.object({
    taskId: taskIdSchema,
    queueId: queuedMessageIdSchema,
    strategy: z.enum(['steer', 'interrupt']).optional(),
  }),
  'search/query': z.object({
    query: z.string(),
    limit: z.number().optional(),
  }),
} as const;
