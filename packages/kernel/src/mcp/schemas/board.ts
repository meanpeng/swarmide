import {
  ASK_USER_DEFAULT_TIMEOUT_SECONDS,
  ASK_USER_MAX_QUESTIONS,
  ASK_USER_MAX_TIMEOUT_SECONDS,
  ASK_USER_MIN_TIMEOUT_SECONDS,
  mapRecommendedIndex,
  normalizeAskUserQuestions,
  type AssignmentId,
} from '@swarmide/shared';
import { z } from 'zod';
import { asId, defineMcpTool, nonNegInt, posSeq, seqArr, str, strArr } from './shared';

const askQuestionSchema = z.object({
  question: str(),
  options: strArr().optional(),
  multiSelect: z.boolean().optional(),
  recommendedIndex: nonNegInt().optional(),
});

/**
 * ask_user tolerance: options are trimmed and de-duplicated, `recommendedIndex` is mapped onto the cleaned options,
 * and the timeout is clamped into range; a question without text or an out-of-range recommendation is rejected.
 */
const askUserRuntimeSchema = z
  .object({
    questions: z.array(
      z.looseObject({
        question: z.unknown().optional(),
        options: z.unknown().optional(),
        multiSelect: z.unknown().optional(),
        recommendedIndex: z.unknown().optional(),
      }),
    ),
    timeoutSeconds: z.number().int().optional(),
  })
  .transform(({ questions, timeoutSeconds }, ctx) => {
    const reject = (message: string) => {
      ctx.issues.push({ code: 'custom', message, input: questions });
      return z.NEVER;
    };
    if (!questions.length) return reject('questions is required');
    if (questions.length > ASK_USER_MAX_QUESTIONS) return reject(`一次最多提 ${ASK_USER_MAX_QUESTIONS} 个问题，请合并或分批提问`);
    for (const [i, q] of questions.entries()) {
      if (typeof q.question !== 'string' || !q.question.trim()) return reject(`questions[${i}].question is required`);
      const options = normalizeAskUserQuestions([{ question: q.question, options: q.options }])[0]!.options;
      const ri = q.recommendedIndex;
      if (ri !== undefined && ri !== null && mapRecommendedIndex(q.options, ri, options) === null)
        return reject(`questions[${i}].recommendedIndex 必须是 options 范围内的下标`);
    }
    const timeout = Math.round(timeoutSeconds ?? ASK_USER_DEFAULT_TIMEOUT_SECONDS);
    return {
      questions: normalizeAskUserQuestions(questions),
      timeoutSeconds: Math.min(ASK_USER_MAX_TIMEOUT_SECONDS, Math.max(ASK_USER_MIN_TIMEOUT_SECONDS, timeout)),
    };
  });

/** Command request text: trimmed, non-empty, bounded. */
const commandText = (field: string, max = 2_000) =>
  z.string().trim().min(1, `${field} 不能为空`).max(max, `${field} 过长（上限 ${max} 字符）`);

export const BOARD_TOOL_SPECS = [
  defineMcpTool({
    name: 'board_post',
    description:
      'Post to the board. Delivered only to seats named in `to` (or @handle mentions in text when `to` is omitted); otherwise it is just recorded. silent=true records without notifying anyone.',
    auth: 'any',
    schema: z.object({
      to: strArr().optional(),
      text: str(),
      refs: seqArr().optional(),
      silent: z.boolean().optional(),
      harnessIssue: z
        .boolean()
        .describe(
          'Mark as a problem with the task setup or environment (missing file, broken credential, tool failing without an error) so it is collected for harness review.',
        )
        .optional(),
    }),
  }),
  defineMcpTool({
    name: 'board_read',
    description: 'Read board events; prefer seqs. Skips noise unless includeSystem=true.',
    auth: 'any',
    schema: z.object({
      seqs: seqArr().optional(),
      since: z.number().int().optional(),
      limit: z.number().int().min(1).max(200).optional(),
      seatHandle: str().optional(),
      includeSteps: z.boolean().optional(),
      includeSystem: z.boolean().optional(),
    }),
  }),
  defineMcpTool({
    name: 'handoff',
    description: 'Hand off work to another active seat.',
    auth: 'any',
    schema: z.object({
      to: str(),
      summary: str(),
      refs: seqArr().optional(),
    }),
  }),
  defineMcpTool({
    name: 'ask_user',
    description:
      'Ask 1-6 option questions (prefer 1-4; recommended first). Member asks go to the lead; lead asks go to the user and auto-adopt the recommended option after timeoutSeconds.',
    auth: 'any',
    schema: z.object({
      questions: z.array(askQuestionSchema).min(1).max(6),
      timeoutSeconds: z.number().int().min(30).max(600).optional(),
    }),
    runtimeSchema: askUserRuntimeSchema,
  }),
  defineMcpTool({
    name: 'pending_decisions',
    description: 'List unresolved decisions delegated to the lead.',
    auth: 'lead',
    schema: z.object({}),
  }),
  defineMcpTool({
    name: 'resolve_decision',
    description: 'Lead: resolve a delegated gate (answer/reopen/waive/approve/reject/wait; rationale required for review).',
    auth: 'lead',
    schema: z.object({
      gateSeq: posSeq(),
      decision: z.enum(['answer', 'reopen', 'waive', 'approve', 'reject', 'wait']),
      answers: z
        .array(
          z.object({
            questionIndex: nonNegInt(),
            selectedOptions: strArr(),
            customText: str().optional(),
            skipped: z.boolean().optional(),
          }),
        )
        .optional(),
      rationale: str().optional(),
    }),
  }),
  defineMcpTool({
    name: 'request_command',
    description: 'Ask lead to run a denied command once.',
    auth: 'any',
    schema: z.object({
      assignmentId: str(),
      command: str(),
      reason: str(),
    }),
    runtimeSchema: z.object({
      assignmentId: asId<AssignmentId>(commandText('assignmentId', 200)),
      command: commandText('command'),
      reason: commandText('reason', 500),
    }),
  }),
  defineMcpTool({
    name: 'respond_command',
    description:
      'Lead: allow or deny a member command request (reason required). Allow runs it once in a kernel sandbox; network: true grants network.',
    auth: 'lead',
    schema: z.object({
      requestId: str(),
      decision: z.enum(['allow', 'deny']),
      reason: str(),
      network: z.boolean().optional(),
    }),
    runtimeSchema: z.object({
      requestId: commandText('requestId', 200),
      decision: z.enum(['allow', 'deny']),
      reason: commandText('reason', 500),
      network: z.boolean().optional(),
    }),
  }),
];
