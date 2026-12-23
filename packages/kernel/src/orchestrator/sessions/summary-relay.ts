import type { BoardRecord, Seat } from '@swarmide/shared';
import type { Store } from '../../db/store';
import { clipText } from '../mcp-compact';
import { OPEN_ASSIGNMENT_STATES } from '../roster/roster-shared';

function assignmentId(event: BoardRecord) {
  const payload = event.payload;
  return payload && typeof payload === 'object' && 'assignmentId' in payload ? payload.assignmentId : undefined;
}

/** For a fresh context, carry live obligations plus the seat's own conversation, never a global board tail. */
export function summaryRelay(store: Store, seat: Seat, delivered: readonly number[], why: 'compacted' | 'restore_failed' | 'fresh') {
  const { taskId, id } = seat;
  const incoming = store.board.eventsBySeqs(taskId, [...delivered]);
  const covered = new Set(incoming.filter((e) => e.kind === 'handoff' || e.kind === 'review_request').map(assignmentId));
  const lines: string[] = [];
  for (const a of store.workflow.assignmentsOf(taskId)) {
    if (!OPEN_ASSIGNMENT_STATES.has(a.state) || covered.has(a.id)) continue;
    if (seat.role !== 'lead' && a.seatId !== id && !(a.state === 'in_review' && a.checkerSeatIds.includes(id))) continue;
    const refs = store.board.assignmentEventRefs(taskId, a.id, a.reviewRound);
    if (a.state === 'in_review') {
      const request = store.board.reviewRoundEvents(taskId, a.id, a.reviewRound).find((e) => e.kind === 'review_request');
      if (request) refs.push(request.seq);
    }
    const links = refs.filter((seq) => !delivered.includes(seq)).map((seq) => '#' + seq);
    lines.push(`- ${a.id} ${a.state} ${a.title} ${links.join(' ')}`.trimEnd());
  }
  for (const e of store.gates.pendingGates(taskId)) {
    if (delivered.includes(e.seq) || (seat.role !== 'lead' && !e.to.includes(id) && !(e.from.kind === 'seat' && e.from.seatId === id)))
      continue;
    lines.push(`- 待处理 #${e.seq} ${clipText(e.body, 100)}`);
  }
  const end = (store.board.headSeq(taskId) ?? 0) + 1;
  // Keep the user's last instruction even if a long stretch of tool work followed it.
  const user = store.board.lastConsumedUserMessage(taskId, id);
  const recent = store.board
    .checkpointConversation(taskId, id, 0, end, 12)
    .filter(
      (e) => !delivered.includes(e.seq) && e.kind !== 'user_message' && e.body.trim() && (e.kind === 'agent_message' || !assignmentId(e)),
    )
    .slice(0, 5);
  if (user && !delivered.includes(user.seq)) recent.push(user);
  for (const e of recent.sort((a, b) => a.seq - b.seq)) {
    lines.push(`- [#${e.seq}] ${e.fromSnapshot?.handle ?? '用户'}：${clipText(e.body.replace(/\s+/g, ' '), 140)}`);
  }
  if (!lines.length) return null;
  const reason =
    why === 'compacted' ? '上一会话已压缩重开' : why === 'restore_failed' ? '上一会话的原生上下文无法恢复' : '此前的会话已结束';
  return [`[摘要接力包：${reason}，详情用 board_read(seqs) 查看]`, ...lines].join('\n');
}
