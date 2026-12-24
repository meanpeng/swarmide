import { presentationOf, type AssignmentId, type BoardEventMeta, type SeatId, type TurnSummary } from '@swarmide/shared';
import { assignmentOf, isDirectedSeatMessage, type TimelineItem } from './mainline';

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

// A decision closes only the preceding arbitration for that exact delivery.
// The kernel puts the initiating dispute first in pending.refs.
export function resolvedArbitrations(events: readonly BoardEventMeta[]) {
  const closed = new Set<number>();
  const pending = new Map<string, { seq: number; dispute?: number }>();
  for (const ev of events) {
    if (ev.kind !== 'system') continue;
    const p = ev.payload;
    if (p?.type !== 'arbitration_pending' && p?.type !== 'arbitration_decision') continue;
    const key = JSON.stringify([p.assignmentId, p.round, p.reviewedSha]);
    if (p.type === 'arbitration_pending') {
      pending.set(key, { seq: ev.seq, dispute: p.cause === 'dispute' ? ev.refs[0] : undefined });
    } else {
      const match = pending.get(key);
      if (!match || match.seq >= ev.seq) continue;
      if (p.nextState === 'arbitrating') continue;
      pending.delete(key);
      if (p.decision === 'escalate') continue;
      closed.add(match.seq);
      if (match.dispute !== undefined) closed.add(match.dispute);
    }
  }
  return closed;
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

function receipt(ev: BoardEventMeta, lead: SeatId) {
  if (ev.kind !== 'system') return false;
  const p = ev.payload;
  return (
    p?.type === 'context_compact_requested' ||
    (p?.type === 'context_compacted' && p.seatId !== lead) ||
    (p?.type === 'staffing_decision' && p.decision === 'approve') ||
    (p?.type === 'integration_check_result' && p.results.length > 0 && p.results.every((r) => r.status === 'passed'))
  );
}

/** Bound each fold by the next visible message, decision or problem. Never infer intent from prose. */
export function requestActivity(
  items: TimelineItem[],
  summaries: readonly TurnSummary[],
  lead: SeatId,
  closed: ReadonlySet<number> = new Set(),
) {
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
    // Only associate a member reply when every trigger points into the same visible assignment.
    const sources = new Map<number, AssignmentId>();
    for (const item of pending) {
      if (item.type === 'collab' && item.assignmentId) for (const event of item.events) sources.set(event.seq, item.assignmentId);
    }
    function sourceOf(events: readonly BoardEventMeta[]) {
      let source: AssignmentId | undefined;
      for (const ev of events) {
        if (ev.kind !== 'agent_message' || ev.payload?.type !== 'turn_message' || !ev.payload.triggerSeqs?.length) return null;
        for (const seq of ev.payload.triggerSeqs) {
          const id = sources.get(seq);
          if (!id || (source && source !== id)) return null;
          source = id;
        }
      }
      return source;
    }
    function groupId(item: TimelineItem) {
      if (item.type === 'turn') return null;
      if (item.type === 'collab') return item.assignmentId ?? sourceOf(item.events);
      if (closed.has(item.ev.seq)) return assignmentOf(item.ev);
      const payload = item.ev.kind === 'system' ? item.ev.payload : null;
      return payload?.type === 'integration_check_result' ? payload.assignmentId : null;
    }
    const grouped: TimelineItem[] = [];
    const runs = new Map<AssignmentId, Extract<TimelineItem, { type: 'collab' }>>();
    for (const item of pending) {
      const id = groupId(item);
      if (id && item.type !== 'turn') {
        const events = item.type === 'collab' ? item.events : [item.ev];
        const run = runs.get(id);
        if (run) run.events.push(...events);
        else {
          const group = { type: 'collab' as const, assignmentId: id, key: events[0]!.seq, events: [...events] };
          runs.set(id, group);
          grouped.push(group);
        }
      } else grouped.push(item);
      if (item.type === 'turn') turns++;
      if (id) assignments.add(id);
      const events = item.type === 'event' ? [item.ev] : item.type === 'turn' ? item.parts.map((p) => p.ev) : item.events;
      for (const ev of events) {
        seqs.push(ev.seq);
        if (ev.from.kind === 'seat') members.add(ev.from.seatId);
        for (const id of ev.to) members.add(id);
        if (ev.kind === 'system' && ev.payload?.type === 'integration_check_result') checks++;
        if (ev.kind === 'system' && ev.payload?.type === 'staffing_decision') for (const id of ev.payload.seatIds ?? []) members.add(id);
      }
    }
    for (const run of runs.values()) run.events.sort((a, b) => a.seq - b.seq);
    members.delete(lead);
    // Positive board sequences are used by the individual assignment disclosures.
    const key = -seqs[0]!;
    out.push({ type: 'activity', key, seqs, items: grouped, members: [...members], assignments: [...assignments], checks, turns });

    pending = [];
  }
  for (const item of items) {
    const fold =
      item.type === 'turn'
        ? processOnly(item, byTurn.get(item.kernelTurnId ?? ''))
        : item.type === 'collab'
          ? item.events.every((ev) => ordinary(ev) || (ev.kind === 'gate' && ev.payload?.type === 'dispute' && closed.has(ev.seq)))
          : receipt(item.ev, lead) ||
            (item.ev.kind === 'system' && item.ev.payload?.type === 'arbitration_pending' && closed.has(item.ev.seq));
    if (fold) pending.push(item);
    else {
      flush();
      out.push(item);
    }
  }
  flush();
  return out;
}
