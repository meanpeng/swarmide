import { z } from 'zod';
import { isProjectCheckName } from '../../orchestrator/checks/project-scripts';
import { sanitizeReviewFindings } from '../../orchestrator/assignments/review';
import { assignmentIdStr, defineMcpTool, nonNegInt, posInt, posSeq, seqArr, str, strArr, trimmedAssignmentIdStr } from './shared';

/** A blocker as a model may send it; incomplete ones are demoted to suggestions, non-objects are dropped. */
const rawBlockerSchema = z
  .object({ file: z.unknown().optional(), line: z.unknown().optional(), repro: z.unknown().optional(), why: z.unknown().optional() })
  .nullable()
  .catch(null);

const DELIVERY_CHECKS_ERROR = '请填写 1 至 8 个已有的 npm 检查脚本名，例如 test 或 typecheck。';
/** `[]` clears the checks; otherwise 1-8 known npm check script names, de-duplicated. */
const deliveryChecksSchema = z
  .array(z.string({ error: DELIVERY_CHECKS_ERROR }).refine(isProjectCheckName, DELIVERY_CHECKS_ERROR), { error: DELIVERY_CHECKS_ERROR })
  .max(8, DELIVERY_CHECKS_ERROR)
  .transform((names) => [...new Set(names)]);
/** Contract lines: omitted means none; empty strings are dropped. */
const contractLines = () =>
  strArr()
    .default([])
    .transform((lines) => lines.filter(Boolean));

export const REVIEW_TOOL_SPECS = [
  defineMcpTool({
    name: 'submit_for_review',
    description: 'Submit a candidate for the kernel to check and send to reviewers.',
    auth: 'any',
    schema: z.object({
      checker: str().describe('Reviewer seat handle; only when the assignment names none.').optional(),
      summary: str().optional(),
      title: str().max(60).optional(),
      assignmentId: trimmedAssignmentIdStr().optional(),
    }),
  }),
  defineMcpTool({
    name: 'read_review_candidate',
    description: 'Read the pinned candidate using assignmentId, round, and full reviewedSha from the review request.',
    auth: 'any',
    schema: z.object({
      assignmentId: assignmentIdStr(),
      round: posInt(),
      reviewedSha: str(),
      diffPath: str().max(300).optional(),
      readPath: str().max(300).optional(),
    }),
  }),
  defineMcpTool({
    name: 'review_verdict',
    description:
      'Submit review verdict. Blockers require a concrete failure path triggerable in real use or normal maintenance within the stated architecture, causing functional breakage, data loss/corruption, state corruption, security bypass, or build/test failures. Put style preferences, synthetic edge cases, or out-of-scope hypotheticals in suggestions.',
    auth: 'any',
    schema: z.object({
      assignmentId: assignmentIdStr(),
      round: posInt(),
      reviewedSha: str(),
      verdict: z.enum(['approve', 'changes_requested']),
      stopReview: z.boolean().describe('Return early only if candidate is unusable.').optional(),
      blockers: z
        .array(
          z.object({
            file: str(),
            line: z.number().int().nullable().optional().describe('Positive source line.'),
            repro: str().describe('Realistic trigger path.'),
            why: str().describe('Concrete impact.'),
          }),
        )
        .optional(),
      suggestions: strArr().optional(),
    }),
    // Incomplete blockers pass validation; `sanitizeReviewFindings` demotes them to suggestions.
    runtimeSchema: z
      .object({
        assignmentId: assignmentIdStr(),
        round: posInt(),
        reviewedSha: str(),
        verdict: z.enum(['approve', 'changes_requested']),
        stopReview: z.boolean().optional(),
        blockers: z.array(rawBlockerSchema).default([]),
        suggestions: z.array(z.unknown()).default([]),
      })
      .transform(({ blockers, suggestions, ...rest }) => ({ ...rest, findings: sanitizeReviewFindings(blockers, suggestions) })),
  }),
  defineMcpTool({
    name: 'dispute',
    description: 'Appeal an invalid review blocker or decision to lead/user with counter-evidence (prefer blockerIds).',
    auth: 'any',
    schema: z.object({
      item: str(),
      reason: str(),
      assignmentId: trimmedAssignmentIdStr().optional(),
      round: posInt().optional(),
      blockerIds: strArr().max(20).optional(),
      blockerIndices: z.array(nonNegInt()).max(20).optional(),
    }),
    // Same fields without the advertised `max(20)` caps, with the dispute desk's own error wording.
    runtimeSchema: z.preprocess(
      (value) =>
        typeof value === 'object' && value !== null && 'blockerIds' in value && value.blockerIds !== undefined
          ? { ...value, blockerIndices: undefined }
          : value,
      z.object({
        item: str(),
        reason: str(),
        assignmentId: trimmedAssignmentIdStr().optional(),
        round: z.number({ error: 'round 必须是正整数' }).int('round 必须是正整数').min(1, 'round 必须是正整数').optional(),
        blockerIds: z
          .array(
            z
              .string({ error: (iss) => `无效的阻断项 ID：${String(iss.input)}` })
              .trim()
              .min(1, { error: (iss) => `无效的阻断项 ID：${String(iss.input)}` }),
            { error: 'blockerIds 必须是非空字符串数组' },
          )
          .min(1, 'blockerIds 必须是非空字符串数组')
          .optional(),
        blockerIndices: z
          .array(
            z
              .number({ error: (iss) => `无效的阻断项索引 ${String(iss.input)}` })
              .int({ error: (iss) => `无效的阻断项索引 ${String(iss.input)}` })
              .min(0, { error: (iss) => `无效的阻断项索引 ${String(iss.input)}` }),
            { error: 'blockerIndices 必须是整数数组' },
          )
          .optional(),
      }),
    ),
  }),
  defineMcpTool({
    name: 'report_done',
    description:
      'Auto-commit pending worktree changes and report completion to lead (pass assignmentId if multiple read-only assignments).',
    auth: 'any',
    schema: z.object({
      summary: str(),
      assignmentId: trimmedAssignmentIdStr().optional(),
    }),
  }),
  defineMcpTool({
    name: 'set_task_contract',
    description:
      'Set task criteria and optional deliveryChecks: package.json script names such as "test" or "typecheck" (not "npm test"). The kernel runs them on every submitted candidate.',
    auth: 'lead',
    schema: z.object({
      doneCriteria: strArr(),
      constraints: strArr().optional(),
      outOfScope: strArr().optional(),
      deliveryChecks: strArr().max(8).optional(),
    }),
    runtimeSchema: z.object({
      doneCriteria: strArr().transform((lines) => lines.filter(Boolean)),
      constraints: contractLines(),
      outOfScope: contractLines(),
      deliveryChecks: deliveryChecksSchema.optional(),
    }),
  }),
  defineMcpTool({
    name: 'assign',
    description: 'Assign one goal, scope, and acceptance brief to an active seat.',
    auth: 'lead',
    schema: z.object({
      seatHandle: str(),
      title: str().max(60),
      brief: str(),
      checkers: strArr()
        .describe('Reviewer handles on this author assignment. Submission notifies them automatically; no separate review assignment.')
        .optional(),
      refs: seqArr().max(10).optional(),
      allowExtraReviewRound: z.boolean().optional(),
      context: z
        .enum(['keep', 'compact', 'reset'])
        .describe(
          'Member session: keep for follow-up, reset for unrelated work, compact when usage is high. Omitted on a large or stale session returns its state instead of assigning.',
        )
        .optional(),
      needs: z
        .object({ hosts: strArr().max(10).optional(), localServer: z.boolean().optional() })
        .describe(
          'Sandbox access the work needs (exact hosts; a local server on localhost), granted while it is open. Refused up front if the member cannot get it.',
        )
        .optional(),
    }),
  }),
  defineMcpTool({
    name: 'cancel_assignment',
    description: 'Cancel one unsubmitted working assignment. Keeps its member and work. In-flight dispatch conflicts.',
    auth: 'lead',
    schema: z.object({ assignmentId: trimmedAssignmentIdStr(), reason: str().trim().min(1).max(500) }),
  }),
  defineMcpTool({
    name: 'bind_assignment_checkers',
    description: 'Bind reviewers to an existing assignment before its first submission.',
    auth: 'lead',
    schema: z.object({ assignmentId: trimmedAssignmentIdStr(), checkers: strArr().min(1) }),
  }),
  defineMcpTool({
    name: 'arbitrate',
    description:
      'Decide an arbitrating assignment: accept, demote blockers (demoteIds/disputeSeq/demoteAll), reopen (max 2), reassign (seatHandle; omit = same seat), escalate to user. rationale required.',
    auth: 'lead',
    schema: z.object({
      assignmentId: trimmedAssignmentIdStr(),
      decision: z.enum(['accept', 'demote', 'reopen', 'reassign', 'escalate']),
      rationale: str(),
      demoteIds: strArr().optional(),
      disputeSeq: posSeq().optional(),
      demoteAll: z.boolean().optional(),
      seatHandle: str().optional(),
    }),
  }),
  defineMcpTool({
    name: 'accept_and_merge',
    description: 'Integrate an approved/waived delivery commit into the task integration branch.',
    auth: 'lead',
    schema: z.object({
      seatHandle: str().optional(),
      assignmentId: assignmentIdStr().optional(),
    }),
  }),
  defineMcpTool({
    name: 'sync_worktree',
    description: 'Sync integration commits into write worktree(s); pass stashDirty=true to stash/merge/restore dirty worktrees.',
    auth: 'lead',
    schema: z.object({
      seatHandle: str().optional(),
      stashDirty: z.boolean().optional(),
    }),
  }),
];
