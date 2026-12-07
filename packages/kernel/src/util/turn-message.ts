import { turnMessageParts, type AgentMessagePayload, type BoardEvent, type BoardRecord, type TurnCheckpointMarker, type TurnStep } from '@swarmide/shared';
import type { TurnMessagePayload } from '@swarmide/shared/v5';

/** SQLite keeps the immutable details together with the segment that flushed them. */
export interface StoredTurnMessage extends AgentMessagePayload {
  steps?: TurnStep[];
}

export function storedTurnMessage(event: BoardRecord): StoredTurnMessage | undefined {
  if (event.kind !== 'agent_message' || !event.payload || typeof event.payload !== 'object') return undefined;
  const payload = event.payload as StoredTurnMessage;
  return payload.segment || payload.turnEnd ? payload : undefined;
}

/**
 * The one place stored board rows become the wire `BoardEvent` union, for historical pages and live pushes alike.
 * Payloads were typed when written: every system / handoff / review row passed the PRESENTATION check in
 * `util/placement.ts`, so the remaining assertion only states what the write path already enforced.
 */
export function boardFeedEvent(event: BoardRecord): BoardEvent {
  const stored = storedTurnMessage(event);
  if (!stored) return event as BoardEvent;
  const { steps = [], checkpoint, flushedItemIds, triggerSeqs, segment, turnEnd } = stored;
  const marker: TurnCheckpointMarker | undefined = checkpoint && {
    key: checkpoint.key, scope: checkpoint.scope, contextBeforeSeq: checkpoint.contextBeforeSeq,
    before: checkpoint.before, after: checkpoint.after,
  };
  return {
    ...event,
    payload: {
      type: 'turn_message', hasSteps: steps.length > 0, parts: turnMessageParts(steps),
      ...(flushedItemIds ? { flushedItemIds } : {}),
      ...(triggerSeqs ? { triggerSeqs } : {}),
      ...(segment ? { segment } : {}),
      ...(turnEnd ? { turnEnd } : {}),
      ...(marker ? { checkpoint: marker } : {}),
    } satisfies TurnMessagePayload,
  } as BoardEvent;
}
