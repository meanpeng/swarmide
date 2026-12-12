import { presentationOf, type AssignmentId, type BoardEventMeta, type SeatId, type TurnSummary } from '@swarmide/shared';
import { isDirectedSeatMessage, type TimelineItem } from './mainline';

export interface RequestActivity {
  type: 'activity';
  key: number;
  seqs: number[];
  items: TimelineItem[];
  members: SeatId[];
  assignments: AssignmentId[];
  checks: number;
  turns: number;
}

// A directed post can be the last answerSeq even though no prose was addressed to the user.
function processOnly(item: Extract<TimelineItem, { type: 'turn' }>, summary: TurnSummary | undefined) {
  if (
    item.final?.kind !== 'agent_message' ||
    item.final.payload?.type !== 'turn_message' ||
    item.final.payload.turnEnd?.stopReason !== 'end_turn' ||
    summary?.stopReason !== 'end_turn'
  )
    return false;
  return (
    item.parts.every(({ kind, ev }) => {
      if (kind === 'steps')
        return (
          ev.kind === 'agent_message' &&
          ev.payload?.type === 'turn_message' &&
          ev.seq !== summary.answerSeq &&
          !ev.payload.parts.some((p) => p.kind === 'text')
        );
      return kind === 'collab' && ordinary(ev);
    }) &&
    (summary.answerSeq === null || item.parts.some(({ ev }) => ev.seq === summary.answerSeq && isDirectedSeatMessage(ev)))
  );
}

function ordinary(ev: BoardEventMeta) {
  if (
    ev.kind === 'gate' ||
    ev.kind === 'user_message' ||
    (ev.kind === 'system' && (ev.commandState || ev.payload?.type === 'command_claim' || ev.payload?.type === 'command_response'))
  )
    return false;
  if (
    ev.kind === 'agent_message' &&
    ev.payload?.type === 'turn_message' &&
    ev.payload.turnEnd &&
    ev.payload.turnEnd.stopReason !== 'end_turn'
  )
    return false;
  return presentationOf(ev.kind, ev.payload)?.severity === 'info';
}

function receipt(ev: BoardEventMeta) {
  if (ev.kind !== 'system') return false;
  const p = ev.payload;
  return (
    (p?.type === 'staffing_decision' && p.decision === 'approve') ||
    (p?.type === 'integration_check_result' && p.results.length > 0 && p.results.every((r) => r.status === 'passed'))
  );
}

/** Bound each fold by the next visible message, decision or problem. Never infer intent from prose. */
export function requestActivity(items: TimelineItem[], summaries: readonly TurnSummary[], lead: SeatId) {
  const byTurn = new Map<string, TurnSummary>(summaries.map((s) => [s.kernelTurnId, s]));
  const out: (TimelineItem | RequestActivity)[] = [];
  let pending: TimelineItem[] = [];
  function flush() {
    const first = pending[0];
    if (!first) return;
    if (pending.length === 1 && first.type === 'collab') {
      out.push(first);
      pending = [];
      return;
    }
    const members = new Set<SeatId>(),
      assignments = new Set<AssignmentId>();
    const seqs: number[] = [];
    let checks = 0,
      turns = 0;
    for (const item of pending) {
      if (item.type === 'turn') turns++;
      if (item.type === 'collab' && item.assignmentId) assignments.add(item.assignmentId);
      const events = item.type === 'event' ? [item.ev] : item.type === 'turn' ? item.parts.map((p) => p.ev) : item.events;
      for (const ev of events) {
        seqs.push(ev.seq);
        if (ev.from.kind === 'seat') members.add(ev.from.seatId);
        for (const id of ev.to) members.add(id);
        if (ev.kind === 'system' && ev.payload?.type === 'integration_check_result') checks++;
        if (ev.kind === 'system' && ev.payload?.type === 'staffing_decision') for (const id of ev.payload.seatIds ?? []) members.add(id);
      }
    }
    members.delete(lead);
    // Positive board sequences are used by the individual assignment disclosures.
    const key = -seqs[0]!;
    out.push({ type: 'activity', key, seqs, items: pending, members: [...members], assignments: [...assignments], checks, turns });

    pending = [];
  }
  for (const item of items) {
    const fold =
      item.type === 'turn'
        ? processOnly(item, byTurn.get(item.kernelTurnId ?? ''))
        : item.type === 'collab'
          ? item.events.every(ordinary)
          : receipt(item.ev);
    if (fold) pending.push(item);
    else {
      flush();
      out.push(item);
    }
  }
  flush();
  return out;
}
