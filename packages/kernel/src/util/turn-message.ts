import {
  turnMessageParts, type BoardEvent, type BoardRecord, type TurnCheckpointMarker, type TurnMessagePayload, type TurnStep,
} from '@swarmide/shared';

import { withoutRosterFingerprints } from './roster-gate';

/**
 * A turn message as SQLite stores it: the wire fields that are known at write time plus the immutable steps of
 * the segment that flushed them. `type`, `hasSteps` and `parts` are derived when projected (`boardFeedEvent`).
 */
export type StoredTurnMessage = Partial<Omit<TurnMessagePayload, 'type' | 'hasSteps' | 'parts'>> & {
  steps?: TurnStep[];
};

export function storedTurnMessage(event: Pick<BoardRecord, 'kind' | 'payload'>): StoredTurnMessage | undefined {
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
  if (!stored) {
    if (event.kind === 'gate' && event.payload && typeof event.payload === 'object' && !Array.isArray(event.payload)) {
      const payload = withoutRosterFingerprints(event.payload as Record<string, unknown>);
      if (payload !== event.payload) return { ...event, payload } as BoardEvent;
    }
    return event as BoardEvent;
  }
  return { ...event, payload: turnMessageProjection(stored) } as BoardEvent;
}

export function turnMessageProjection(stored: StoredTurnMessage): TurnMessagePayload {
  const { steps = [], checkpoint, flushedItemIds, triggerSeqs, segment, turnEnd } = stored;
  const marker: TurnCheckpointMarker | undefined = checkpoint && {
    key: checkpoint.key, scope: checkpoint.scope, contextBeforeSeq: checkpoint.contextBeforeSeq,
    before: checkpoint.before, after: checkpoint.after,
  };
  return {
    type: 'turn_message', hasSteps: steps.length > 0, parts: turnMessageParts(steps),
    ...(flushedItemIds ? { flushedItemIds } : {}),
    ...(triggerSeqs ? { triggerSeqs: triggerSeqs.slice(0, 256) } : {}),
    ...(segment ? { segment } : {}),
    ...(turnEnd ? { turnEnd } : {}),
    ...(marker ? { checkpoint: marker } : {}),
  };
}
