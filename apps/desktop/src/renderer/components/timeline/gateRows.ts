import type { BoardEvent, StaffingProposalPayload } from '@swarmide/shared';

/** Index the kernel's gate states and receipt pointers for the current viewport's source filter. */
export function timelineGateRows(events: readonly BoardEvent[], visibleEvents: readonly BoardEvent[]) {
  const visible = new Set(visibleEvents.map((event) => event.seq));
  const staffingProposalByReceipt = new Map<number, { ev: BoardEvent; payload: StaffingProposalPayload }>();
  const decidedProposalWithDecisionSeq = new Set<number>();
  const escalationGateSeqs = new Set<number>();
  const askUserGateSeqs = new Set<number>();
  const gateRedirects = new Map<number, number>();

  for (const ev of events) {
    if (ev.kind !== 'gate') continue;
    const gate = ev.payload;
    if (gate?.type === 'staffing_proposal' && gate.status !== 'pending' && gate.receiptSeq !== undefined) {
      staffingProposalByReceipt.set(gate.receiptSeq, { ev, payload: gate });
      if (visible.has(gate.receiptSeq)) {
        decidedProposalWithDecisionSeq.add(ev.seq);
        gateRedirects.set(ev.seq, gate.receiptSeq);
      }
    }
    if (!visible.has(ev.seq)) continue;
    if (gate?.type === 'review_escalation' && gate.status === 'resolved') escalationGateSeqs.add(ev.seq);
    if (gate?.type === 'ask_user' && gate.status === 'resolved') {
      askUserGateSeqs.add(ev.seq);
      if (gate.receiptSeq !== undefined) gateRedirects.set(gate.receiptSeq, ev.seq);
    }
  }
  return { staffingProposalByReceipt, decidedProposalWithDecisionSeq, escalationGateSeqs, askUserGateSeqs, gateRedirects };
}
