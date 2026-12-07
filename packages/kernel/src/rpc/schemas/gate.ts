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
    answer: z.string().optional(),
    selectedOption: z.string().nullable().optional(),
    answers: z.array(askUserQuestionAnswerSchema).optional(),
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
