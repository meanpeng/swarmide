import type { ApprovalRequest, AttentionItem, GateView, TaskId } from '@swarmide/shared';
import type { Store } from '../../db/store';
import { withSessionHints } from '../policy';

const firstLine = (text: string): string =>
  text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean) ?? '';

function approvalSummary(a: ApprovalRequest): string {
  if (a.command) return a.command;
  if (a.paths.length) return a.paths.join(', ');
  return a.title;
}

function approvalItem(a: ApprovalRequest): AttentionItem {
  return {
    source: 'approval',
    id: a.id,
    status: a.state,
    detail: withSessionHints(a),
    taskId: a.taskId,
    lane: 'decision',
    owner: 'user',
    title: a.title,
    summary: approvalSummary(a),
    actor: a.seatId,
    createdAt: a.createdAt,
    updatedAt: a.decidedAt ?? a.createdAt,
    countsAsTodo: true,
  };
}

function gateItem(g: GateView & { countsAsTodo: boolean }): AttentionItem {
  return {
    source: 'gate',
    id: g.seq,
    status: g.status,
    fromSnapshot: g.fromSnapshot,
    detail: g.payload as Extract<AttentionItem, { source: 'gate' }>['detail'],
    taskId: g.taskId,
    lane: g.lane,
    owner: g.owner,
    // `title`/`summary` are display strings; classification uses `kind`, `lane` and `owner` only.
    title: firstLine(g.title),
    summary: g.title,
    actor: g.from?.kind === 'seat' ? g.from.seatId : 'kernel',
    createdAt: g.createdAt,
    updatedAt: g.updatedAt,
    countsAsTodo: g.countsAsTodo,
    ...(g.receiptSeq ? { receipt: { summary: firstLine(g.title), seq: g.receiptSeq } } : {}),
  };
}

/**
 * 「需要你」projection (contract v5): pending command approvals plus pending gates, in one list with one
 * todo-count rule. Merge preview is never part of it (`projectGateView` excludes it; it stays a live probe).
 */
export function buildAttention(store: Store, taskId: TaskId | readonly TaskId[]): AttentionItem[] {
  const items = [...store.workflow.pendingApprovals(taskId).map(approvalItem), ...store.gates.listPendingGateViews(taskId).map(gateItem)];
  return items.sort((a, b) => a.createdAt - b.createdAt);
}
