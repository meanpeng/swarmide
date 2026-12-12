import type { BoardSeq, CommandRequestState, SystemPayloadType } from '@swarmide/shared';

/** System payload types whose latest fact decides a command request's state (see `commandStateOf`). */
export const COMMAND_FACT_TYPES = ['command_request', 'command_claim', 'command_response'] as const satisfies readonly SystemPayloadType[];

/** Shared projection for historical command facts and live board events. */
export function commandStateOf(
  asOfSeq: BoardSeq,
  fact: { type: unknown; outcome?: unknown; timedOut?: unknown; exitCode?: unknown },
): CommandRequestState {
  if (fact.type === 'command_request') return { asOfSeq, status: 'pending' };
  if (fact.type === 'command_claim') return { asOfSeq, status: 'running' };
  if (fact.outcome === 'completed') {
    return fact.timedOut
      ? { asOfSeq, status: 'timed_out' }
      : { asOfSeq, status: 'completed', exitCode: typeof fact.exitCode === 'number' ? fact.exitCode : null };
  }
  return { asOfSeq, status: fact.outcome === 'denied' || fact.outcome === 'refused' ? fact.outcome : 'unknown' };
}
