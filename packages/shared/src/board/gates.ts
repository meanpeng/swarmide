/**
 * Contract v5 · `kind: 'gate'` payloads. The per-kind business shapes stay as defined today
 * (payloads.ts / talent.ts); v5 adds the two gate-table artifacts that were untyped and fixes placement.
 * Gates are their own anchor: `{ gate: <this event's seq> }` is implied and not repeated in the payload.
 */
import type { AssignmentId } from '../core';
import type { ReviewBlocker } from '../domain';
import type { GatePayload } from '../payloads';
import type { Links, Severity } from './common';

/** Author's dispute of review blockers; lead-owned, shown as a process row under its assignment. */
export interface DisputePayload {
  type: 'dispute';
  item: string;
  reason: string;
  assignmentId: AssignmentId;
  round?: number;
  blockerIndices?: number[];
  disputedBlockers?: ReviewBlocker[];
}

/** Ping-pong circuit breaker notice (stored through the gate table today). */
export interface PingpongPausedPayload {
  type: 'pingpong_paused';
  count: number;
  limit: number;
}

export type GateEventPayload = (GatePayload | DisputePayload | PingpongPausedPayload) & { links?: Links; severity?: Severity };

export type GateEventType = GateEventPayload['type'];
