import type { Assignment, DeliveryPreflightResult, MergeApplyResult, Seat, TaskId } from '@swarmide/shared';
import { KernelError } from '../../errors';
import { leadUsesIntegrationWorktree } from '../../util/lead-worktree';
import type { McpArgs } from '../../mcp/schemas';
import { emitTask, type OrchestratorContext } from '../context';
import type { IntegrationChecks } from '../checks/integration-checks';
import type { DecisionGates } from '../gates';
import { finalizeMergeInTx } from '../merge-intent';
import type { WorktreeFlow } from '../worktree-flow';
import { assertSeatNotFrozen, commitSeatWorkAndEmit } from './assignment-guards';
import { reconcileEscalations } from './assignment-review';
import { hasApprovalQuorum } from './review';

/** Merging reviewed work: accept_and_merge into the integration branch, and the user-confirmed merge into the target branch. */

export interface MergeDeps {
  readonly integrationChecks: IntegrationChecks;
  readonly gates: DecisionGates;
  readonly wtFlow: WorktreeFlow;
  readonly sessions: { dropSeatSession(seat: Seat): Promise<void> };
}

function hasReviewClearance(ctx: OrchestratorContext, a: Assignment): boolean {
  return (
    a.state === 'accepted' &&
    Boolean(a.deliverySha) &&
    (ctx.store.workflow.hasReviewWaiver(a) || hasApprovalQuorum(a, ctx.store.workflow.verdicts(a.taskId, a.id, a.reviewRound)))
  );
}

/** accept_and_merge: integrates a reviewed delivery into the task's integration branch and runs integration checks. */
export async function acceptAndMerge(
  ctx: OrchestratorContext,
  deps: MergeDeps,
  taskId: TaskId,
  leadSeat: Seat,
  args: McpArgs<'accept_and_merge'>,
): Promise<{
  status: string;
  integrationHead?: string;
  integrationWorktree?: string;
  conflictFiles?: string[];
  checks?: DeliveryPreflightResult[];
}> {
  const { store } = ctx;
  let targetSeat: Seat | null = null,
    assignment: Assignment | null = null;
  if (args.assignmentId) {
    assignment = store.workflow.getAssignment(taskId, args.assignmentId);
    if (assignment) targetSeat = store.tasks.getSeat(taskId, assignment.seatId);
  } else if (args.seatHandle) {
    targetSeat = ctx.resolveTargetSeat(taskId, args.seatHandle);
    assignment = store.workflow.assignmentsOf(taskId, targetSeat.id).reverse()[0] ?? null;
  }
  if (!targetSeat) throw new KernelError('not_found', 'target seat or assignment not found');
  assertSeatNotFrozen(ctx, taskId, targetSeat.id, (r) => `成员 @${targetSeat!.handle} 的工作树写锁已冻结（${r}），禁止验收或合入`);
  if (!assignment?.deliverySha || !hasReviewClearance(ctx, assignment))
    throw new KernelError('conflict', '交付须由本轮指定审查人全部通过，或经裁决明确豁免，才能合入');

  const reviewedSha = assignment.deliverySha;
  if (reviewedSha === 'no-git-commit') return { status: 'accepted_no_worktree' };
  if (!store.runtime.worktree(taskId, targetSeat.id)) throw new KernelError('conflict', '交付的工作树不可用，无法合入已审查的提交');

  // If the lead owns the integration worktree and has uncommitted edits there, commit them first so git merge succeeds without loss.
  if (leadUsesIntegrationWorktree(store, taskId) && store.runtime.worktree(taskId, null)) {
    await commitSeatWorkAndEmit(ctx, taskId, leadSeat, '合入成员交付前保存主控改动', null);
  }

  const accepted = assignment;
  const res = await ctx.worktrees.integrateSeatBranch(taskId, targetSeat.id, {
    sha: reviewedSha,
    validate: () => {
      const cur = store.workflow.getAssignment(taskId, accepted.id);
      if (!cur || cur.reviewRound !== accepted.reviewRound || cur.deliverySha !== reviewedSha || !hasReviewClearance(ctx, cur)) {
        throw new KernelError('conflict', '交付的审查状态已变化，请重新核对');
      }
    },
  });
  for (const sid of [targetSeat.id, null]) {
    const wt = store.runtime.worktree(taskId, sid);
    if (wt) ctx.emit('worktree/updated', { worktree: wt });
  }

  if (res.status === 'conflict') {
    const ev = store.tx(() => {
      const cur = store.workflow.getAssignment(taskId, accepted.id);
      if (cur?.state === 'accepted' && cur.reviewRound === accepted.reviewRound && cur.deliverySha === reviewedSha) {
        store.workflow.updateAssignment(taskId, accepted.id, { state: 'changes_requested' }, ctx.now());
        store.workflow.setAssignmentRoundLimit(
          taskId,
          accepted.id,
          Math.max(store.workflow.assignmentRoundLimit(taskId, accepted.id, ctx.maxReviewRounds), accepted.reviewRound + 1),
        );
      }
      const e = store.board.appendEvent({
        taskId,
        kind: 'system',
        from: { kind: 'kernel' },
        body: `@${targetSeat!.handle} 的已审查提交合入集成分支时发生冲突（${res.conflictFiles.join(', ')}）。请处理冲突后重新提审。`,
        payload: { type: 'integration_conflict', seatId: targetSeat!.id, assignmentId: accepted.id, conflictFiles: res.conflictFiles },
        createdAt: ctx.now(),
      });
      if (targetSeat!.lifecycle === 'active') store.board.insertDelivery(taskId, e.seq, targetSeat!.id, 'handoff');
      store.board.insertDelivery(taskId, e.seq, leadSeat.id, 'lead');
      return store.board.getEvent(taskId, e.seq)!;
    });
    ctx.emit('board/appended', { event: ev });
    ctx.drainQueue();
  }
  const integrationWorktree = store.runtime.worktree(taskId, null)?.path;
  const task = store.tasks.getTask(taskId),
    targetBranch = store.tasks.taskExt(taskId).targetBranch;
  const syncHint =
    (res.status === 'merged' || res.status === 'up_to_date') && integrationWorktree && task?.projectDir
      ? `已合入集成分支（${integrationWorktree} @ ${res.integrationHead.slice(0, 10)}），主工作区 ${task.projectDir}${targetBranch ? `（${targetBranch}）` : ''} 尚未更新；全部交付验收后由用户在界面预览、检查并确认合入主分支。`
      : undefined;
  const checks =
    res.status === 'merged' || res.status === 'up_to_date'
      ? await deps.integrationChecks.checkIntegrated(taskId, res.integrationHead, accepted.id)
      : [];
  return {
    ...res,
    ...(checks.length ? { checks } : {}),
    ...(integrationWorktree ? { integrationWorktree } : {}),
    ...(syncHint ? { mainUpdated: false as const, ...(targetBranch ? { targetBranch } : {}), syncHint } : {}),
  };
}

/** Applies the previewed integration result to the user's target branch once integration checks passed, then cleans up. */
export async function mergeApply(
  ctx: OrchestratorContext,
  deps: MergeDeps,
  taskId: TaskId,
  expectedTargetHead: string,
  expectedCandidateSha: string,
): Promise<MergeApplyResult> {
  const { store } = ctx;
  if (!expectedTargetHead || !expectedCandidateSha) throw new KernelError('bad_request', '请使用包含目标与候选 SHA 的最新合入预览');
  const res = await ctx.worktrees.mergeApply(
    taskId,
    expectedTargetHead,
    expectedCandidateSha,
    (t, th, cs) => deps.integrationChecks.requirePassed(t, th, cs),
    (info) => finalizeMergeInTx(store, info),
  );
  const integration = store.runtime.worktree(taskId, null);
  if (integration) ctx.emit('worktree/updated', { worktree: integration });
  if (res.status === 'merged') {
    if (res.receipt) ctx.emit('board/appended', { event: res.receipt });
    deps.gates.reconcileStale(taskId, (id) => reconcileEscalations(ctx, deps.gates, id));
    emitTask(ctx, taskId);
    const cleanup = await deps.wtFlow.cleanupTask(taskId, (seat) => deps.sessions.dropSeatSession(seat));
    if (res.intentId && !(cleanup.failed && cleanup.failed.length > 0)) store.runtime.clearMergeIntentCleanup(res.intentId, ctx.now());
    return { status: res.status, mergedSha: res.mergedSha, cleanup };
  }
  if (res.status === 'stale')
    ctx.emit('kernel/notice', { level: 'warn', message: '目标分支或候选提交在预览后已变化，请刷新预览后再次确认合入。', taskId });
  else if (res.status === 'conflict')
    ctx.emit('kernel/notice', {
      level: 'error',
      message: `合入存在冲突${res.conflictFiles?.length ? `（${res.conflictFiles.join(', ')}）` : ''}，已保持主工作区未修改。`,
      taskId,
    });
  return { status: res.status, mergedSha: res.mergedSha };
}
