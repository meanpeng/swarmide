import { z } from 'zod';
import { askUserQuestionAnswerSchema, boardSeqSchema, taskIdSchema } from './shared';

export const GATE_RPC_SCHEMAS = {
  'gate/decideQuotaBlocked': z.object({
    taskId: taskIdSchema,
    gateSeq: boardSeqSchema,
    decision: z.literal('wait'),
  }),
  'gate/answerAskUser': z.object({
    taskId: taskIdSchema,
    gateSeq: boardSeqSchema,
    answers: z.array(askUserQuestionAnswerSchema),
  }),
  'gate/pauseAskUserTimeout': z.object({
    taskId: taskIdSchema,
    gateSeq: boardSeqSchema,
  }),
  'gate/cancelAskUser': z.object({
    taskId: taskIdSchema,
    gateSeq: boardSeqSchema,
  }),
} as const;
