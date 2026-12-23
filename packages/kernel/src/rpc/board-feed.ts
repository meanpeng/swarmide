import type { BoardEvent, BoardRecord, BoardSeq, TaskId } from '@swarmide/shared';
import type { Store } from '../db/store';
import { commandStateOf } from '../util/command-state';
import { boardFeedEvent } from '../util/turn-message';

function commandPayload(event: BoardEvent) {
  if (event.kind !== 'system') return null;
  const p = event.payload;
  return p?.type === 'command_request' || p?.type === 'command_claim' || p?.type === 'command_response' ? p : null;
}

export function projectLiveBoardEvent(record: BoardRecord): BoardEvent {
  const event = boardFeedEvent(record);
  const command = commandPayload(event);
  return command && event.kind === 'system' ? { ...event, commandState: commandStateOf(event.seq, command) } : event;
}

/** Historical pages also project lifecycle facts and staffing receipts outside the requested window. */
export function projectBoardFeed(store: Store, taskId: TaskId, events: readonly BoardEvent[]): BoardEvent[] {
  const commandIds = new Set<string>();
  const staffingGateSeqs: BoardSeq[] = [];
  for (const event of events) {
    const requestId = commandPayload(event)?.requestId;
    if (requestId) commandIds.add(requestId);
    if (
      event.kind === 'gate' &&
      event.payload?.type === 'staffing_proposal' &&
      event.payload.status !== 'pending' &&
      event.payload.receiptSeq === undefined
    ) {
      staffingGateSeqs.push(event.seq);
    }
  }
  const ids = new Set(
    events.flatMap((e) => (e.kind === 'review_verdict' && e.payload.autoDemotedCount === undefined ? [e.payload.assignmentId] : [])),
  );
  const demotions = ids.size ? store.workflow.verdictDemotions(taskId, ids) : [];
  const commandStates = store.execution.latestCommandStates(taskId, [...commandIds]);
  const staffingReceipts = store.execution.staffingReceiptSeqs(taskId, staffingGateSeqs);
  return events.map((event) => {
    if (event.kind === 'review_verdict' && event.payload.autoDemotedCount === undefined) {
      const p = event.payload;
      const match = demotions.find(
        (d) =>
          d.assignmentId === p.assignmentId &&
          d.round === p.round &&
          d.checkerSeatId === p.checkerSeatId &&
          d.reviewedSha === p.reviewedSha &&
          d.createdAt === event.createdAt,
      );
      if (match) return { ...event, payload: { ...p, autoDemotedCount: match.count } };
    }
    if (event.kind === 'system') {
      const requestId = commandPayload(event)?.requestId;
      const commandState = requestId ? commandStates.get(requestId) : undefined;
      if (commandState) return { ...event, commandState };
    }
    if (event.kind === 'gate' && event.payload?.type === 'staffing_proposal') {
      const receiptSeq = staffingReceipts.get(event.seq);
      if (receiptSeq !== undefined) return { ...event, payload: { ...event.payload, receiptSeq } };
    }
    return event;
  });
}
