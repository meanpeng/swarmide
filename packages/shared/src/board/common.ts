/**
 * Contract v5 · shared vocabulary for board events, projections and presentation.
 * See docs/proposals/2026-12-ui-contract-v5.md §4.1–4.3.
 */
import type { AssignmentId, BoardSeq, Brand, SeatId } from '../core';

/** Kernel-generated turn id; stable from turn start, even when the engine-native turn id is still null. */
export type KernelTurnId = Brand<string, 'KernelTurnId'>;

/** The only three timeline forms (V1), plus `hidden` for facts that exist for agents/audit only. */
export type Form = 'message' | 'process' | 'decision' | 'hidden';

export type Severity = 'info' | 'warn' | 'error';

/** Primary display position. Exactly one per event so a row is never rendered twice. */
export type Anchor =
  | { turn: KernelTurnId }
  | { assignment: AssignmentId }
  | { gate: BoardSeq }
  | { task: true };

export type AnchorKind = 'turn' | 'assignment' | 'gate' | 'task';

/** Optional cross-view relations (jump targets). Never used to decide where a row is shown. */
export interface Links {
  turn?: KernelTurnId;
  assignment?: AssignmentId;
  gate?: BoardSeq;
  seat?: SeatId;
  refs?: BoardSeq[];
}

/** Common header every typed system/collab payload carries. */
export interface Placement<A extends Anchor = Anchor> {
  anchor: A;
  links: Links;
  severity: Severity;
}
