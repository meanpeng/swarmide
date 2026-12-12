import {
  clipPayloadText,
  payloadBudgetFor,
  payloadBytes,
  presentationOf,
  type Anchor,
  type AssignmentId,
  type BoardEventKind,
  type BoardSeq,
  type DisputePayload,
  type KernelTurnId,
  type Links,
  type Placement,
  type Presentation,
  type SeatId,
} from '@swarmide/shared';

/** Board kinds whose payloads carry a placement header (contract v5). Gates are their own anchor. */
const PLACED_KINDS: ReadonlySet<BoardEventKind> = new Set(['system', 'handoff', 'review_request', 'review_verdict']);

type Payload = Record<string, unknown>;

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const seqOf = (v: unknown): number | undefined => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : undefined);

/**
 * Adds `anchor` / `links` / `severity` to a placed board payload, derived from the presentation table and
 * typed payload fields only (never from the body). A system or handoff payload whose type is not declared
 * in `PRESENTATION` is rejected, so body-only or unclassified board facts cannot be written.
 */
export function withPlacement(kind: BoardEventKind, payload: unknown, kernelTurnId: string | null, refs: readonly number[]): unknown {
  if (!PLACED_KINDS.has(kind)) return payload;
  const p = payload && typeof payload === 'object' && !Array.isArray(payload) ? (payload as Payload) : null;
  const decl = presentationOf(kind, p);
  if (!decl) {
    const tag = typeof p?.type === 'string' ? `${kind}:${p.type}` : 'none';
    throw new Error(`board ${kind} event needs a payload type declared in PRESENTATION (got ${tag})`);
  }
  return { ...p, ...placementOf(decl, p ?? {}, kernelTurnId, refs) };
}

/** Report and dispute facts already store typed assignment IDs. Add their header as they enter the board feed. */
export function withAssignmentFeedPlacement(
  kind: BoardEventKind,
  payload: unknown,
  kernelTurnId: string | null,
  refs: readonly number[],
): unknown {
  if (kind !== 'agent_message' && kind !== 'gate') return payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  const record = payload as Payload;
  const decl = presentationOf(kind, record);
  if (decl?.anchor !== 'assignment') return payload;
  const placement = placementOf(decl, record, kernelTurnId, refs);
  if (kind === 'gate' && record.type === 'dispute') {
    if (!('assignment' in placement.anchor) && !('task' in placement.anchor)) return payload;
    // The row renders the board body. Keep evidence in the durable dispute for arbitration.
    const summary: DisputePayload = { type: 'dispute', anchor: placement.anchor, links: {}, severity: placement.severity };
    // An unassociated dispute can carry a caller-supplied ID. An over-budget ID cannot anchor a wire row.
    return payloadBytes(summary) <= payloadBudgetFor('gate:dispute') ? summary : { ...summary, anchor: { task: true } };
  }
  const placed = { ...record, ...placement };

  // The stored report may already fill its budget. Account for the wire header in the projected summary.
  if (kind === 'agent_message' && typeof record.summary === 'string') {
    const available = payloadBudgetFor('agent_message:report_done') - payloadBytes({ ...placed, summary: '' }) + 2;
    return { ...placed, summary: clipPayloadText(record.summary, available) };
  }
  return placed;
}

function placementOf(decl: Presentation, p: Payload, kernelTurnId: string | null, refs: readonly number[]): Placement {
  const assignment = str(p.assignmentId) as AssignmentId | undefined;
  const gate = (seqOf(p.gateSeq) ?? seqOf(p.proposalSeq)) as BoardSeq | undefined;
  const seat = (str(p.seatId) ?? str(p.authorSeatId) ?? str(p.checkerSeatId)) as SeatId | undefined;
  const turn = kernelTurnId as KernelTurnId | null;
  let anchor: Anchor = { task: true };
  if (decl.anchor === 'turn' && turn) anchor = { turn };
  else if (decl.anchor === 'assignment' && assignment) anchor = { assignment };
  else if (decl.anchor === 'gate' && gate) anchor = { gate };
  const links: Links = {
    ...(turn ? { turn } : {}),
    ...(assignment ? { assignment } : {}),
    ...(gate ? { gate } : {}),
    ...(seat ? { seat } : {}),
    ...(refs.length ? { refs: [...refs] as BoardSeq[] } : {}),
  };
  return { anchor, links, severity: decl.severity };
}
