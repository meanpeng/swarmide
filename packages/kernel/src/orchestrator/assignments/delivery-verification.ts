import { formatCommitRef, type Assignment, type AssignmentId, type BoardRecord, type BoardSeq, type DeliveryPreflightResult, type Seat, type TaskId } from '@swarmide/shared';
import { KernelError } from '../../errors';
import type { OrchestratorContext } from '../context';

interface ReportedCheck { command: string; exitCode: number; output: string; }
export interface DeliveryVerification { preparedSeq: BoardSeq; source: 'author_reported'; checks: ReportedCheck[]; }
interface VerificationReceipt {
  type?: string;
  assignmentId: AssignmentId;
  round: number;
  deliverySha: string;
  verification: DeliveryVerification;
  checkerHandles?: string[];
  checkers?: string[];
}
interface PreparedCheck { type: 'delivery_check_prepared'; assignmentId: AssignmentId; round: number; baseSha: string; deliverySha: string; worktree: string; }
export interface CheckedDelivery { assignmentId: AssignmentId | null; reviewRound: number; deliverySha: string | null; checkers: string[]; status?: 'verification_failed' | 'checking'; note?: string; verificationSeq?: BoardSeq; preflight?: DeliveryPreflightResult[]; }

export function readVerification(input: unknown): DeliveryVerification | null {
  if (input === undefined) return null;
  const v = input as { preparedSeq?: unknown; checks?: unknown } | null;
  if (!v || typeof v.preparedSeq !== 'number' || !Number.isSafeInteger(v.preparedSeq) || v.preparedSeq < 1 || !Array.isArray(v.checks) || v.checks.length < 1 || v.checks.length > 8)
    throw new KernelError('bad_request', 'verification requires preparedSeq and one to eight check results');
  const checks = v.checks.map((item: unknown): ReportedCheck => {
    const c = item as Partial<ReportedCheck> | null;
    if (!c || typeof c.command !== 'string' || !c.command.trim() || c.command.length > 500 || /[\r\n\x00]/.test(c.command) || typeof c.exitCode !== 'number' || !Number.isInteger(c.exitCode) || c.exitCode < 0 || c.exitCode > 255 || typeof c.output !== 'string')
      throw new KernelError('bad_request', 'each check requires a single-line command, an exit code (0–255), and output');
    const output = c.output.trim();
    return { command: c.command.trim(), exitCode: c.exitCode, output: output.length > 2000 ? `…（仅保留末尾 2000 字符）\n${output.slice(-2000)}` : output };
  });
  return { preparedSeq: v.preparedSeq as BoardSeq, source: 'author_reported', checks };
}

export const formatVerification = (v: DeliveryVerification): string => v.checks.map(({ command, exitCode }) => `- ${command} (exit ${exitCode})`).join('\n');

export function preparationOf(event: BoardRecord | null | undefined): PreparedCheck | null {
  const payload = event?.payload as PreparedCheck | null | undefined;
  return event?.kind === 'system' && event.from.kind === 'kernel' && payload?.type === 'delivery_check_prepared' ? payload : null;
}

function receiptOf(event: BoardRecord): VerificationReceipt | null {
  const p = event.payload as VerificationReceipt | null;
  return p?.verification?.source === 'author_reported' && (event.kind === 'review_request' || (event.kind === 'handoff' && event.from.kind === 'kernel' && p.type === 'delivery_check_failed')) ? p : null;
}

export function replayVerification(events: BoardRecord[], verification: DeliveryVerification): CheckedDelivery | null {
  for (const event of events) {
    const receipt = receiptOf(event);
    if (receipt?.verification.preparedSeq !== verification.preparedSeq) continue;
    if (JSON.stringify(receipt.verification.checks) !== JSON.stringify(verification.checks)) throw new KernelError('conflict', '这次验证已记录，请重新准备后再提交新的验证结果');
    return {
      assignmentId: receipt.assignmentId, reviewRound: event.kind === 'handoff' ? receipt.round - 1 : receipt.round,
      deliverySha: receipt.deliverySha, checkers: receipt.checkerHandles ?? receipt.checkers ?? [],
      ...(event.kind === 'handoff' ? { status: 'verification_failed' as const } : {}), verificationSeq: event.seq,
    };
  }
  return null;
}

export function clearPendingCheckFailures(ctx: OrchestratorContext, taskId: TaskId, recipients: Seat['id'][], events: BoardRecord[], now: number): void {
  const failures = new Set(events.filter((e) => e.kind === 'handoff' && receiptOf(e)).map((e) => e.seq));
  if (failures.size === 0) return;
  for (const seatId of new Set(recipients)) {
    const stale = ctx.store.board.deliveriesFor(taskId, seatId, ['pending']).filter((d) => failures.has(d.seq));
    ctx.store.board.setDeliveryState(taskId, seatId, stale.map((d) => d.seq), 'consumed', now);
  }
}

export function recordCheckFailure(
  ctx: OrchestratorContext, assignment: Assignment, author: Seat, leadSeatId: Seat['id'],
  prepared: PreparedCheck, verification: DeliveryVerification, related: BoardRecord[], now: number,
): BoardRecord {
  return ctx.store.tx(() => {
    const event = ctx.store.board.appendEvent({
      taskId: assignment.taskId, kind: 'handoff', from: { kind: 'kernel' }, refs: [verification.preparedSeq], createdAt: now,
      body: `@${author.handle} 的交付 ${formatCommitRef(prepared.deliverySha)} 验证未通过（作者报告）。请修复后重新准备并执行检查。\n${formatVerification(verification)}`,
      payload: { ...prepared, type: 'delivery_check_failed', authorSeatId: author.id, verification },
    });
    if (!related.some((prev) => prev.kind === 'handoff' && receiptOf(prev))) {
      ctx.store.board.insertDelivery(assignment.taskId, event.seq, author.id, 'handoff');
      if (leadSeatId !== author.id) ctx.store.board.insertDelivery(assignment.taskId, event.seq, leadSeatId, 'lead');
    }
    ctx.store.tasks.updateTaskExt(assignment.taskId, { stallStage: 0 });
    return ctx.store.board.getEvent(assignment.taskId, event.seq)!;
  });
}
