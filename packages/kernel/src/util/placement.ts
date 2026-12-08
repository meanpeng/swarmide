import {
  payloadBudgetFor, payloadBytes, presentationKeyOf, presentationOf, type Anchor, type BoardEventKind,
  type Links, type Placement,
} from '@swarmide/shared';
import { storedTurnMessage, turnMessageProjection } from './turn-message';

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
export function withPlacement(
  kind: BoardEventKind, payload: unknown, kernelTurnId: string | null, refs: readonly number[],
): unknown {
  if (!PLACED_KINDS.has(kind)) return payload;
  const p = payload && typeof payload === 'object' && !Array.isArray(payload) ? (payload as Payload) : null;
  const decl = presentationOf(kind, p);
  if (!decl) {
    const tag = typeof p?.type === 'string' ? `${kind}:${p.type}` : 'none';
    throw new Error(`board ${kind} event needs a payload type declared in PRESENTATION (got ${tag})`);
  }
  const assignment = str(p?.assignmentId);
  const gate = seqOf(p?.gateSeq) ?? seqOf(p?.proposalSeq);
  const seat = str(p?.seatId) ?? str(p?.authorSeatId) ?? str(p?.checkerSeatId);
  let anchor: Anchor = { task: true };
  if (decl.anchor === 'turn' && kernelTurnId) anchor = { turn: kernelTurnId as never };
  else if (decl.anchor === 'assignment' && assignment) anchor = { assignment: assignment as never };
  else if (decl.anchor === 'gate' && gate) anchor = { gate: gate as never };
  const links: Links = {
    ...(kernelTurnId ? { turn: kernelTurnId as never } : {}),
    ...(assignment ? { assignment: assignment as never } : {}),
    ...(gate ? { gate: gate as never } : {}),
    ...(seat ? { seat: seat as never } : {}),
    ...(refs.length ? { refs: [...refs] as never } : {}),
  };
  const placement: Placement = { anchor, links, severity: decl.severity };
  return { ...(p ?? {}), ...placement };
}

/** Measures the same payload that board/page and live pushes project. */
export function payloadBudgetViolation(kind: BoardEventKind, payload: unknown): string | null {
  if (payload === undefined || payload === null) return null;
  const stored = storedTurnMessage({ kind, payload });
  const projected = stored ? turnMessageProjection(stored) : payload;
  const key = presentationKeyOf(kind, projected);
  if (!key) return null;
  const bytes = payloadBytes(projected);
  const budget = payloadBudgetFor(key);
  return bytes > budget ? `board ${key} payload is ${bytes} bytes, over its ${budget}-byte budget` : null;
}

export function assertPayloadBudget(kind: BoardEventKind, payload: unknown): void {
  const violation = payloadBudgetViolation(kind, payload);
  if (violation) throw new Error(`${violation}; shorten it or move the detail behind a detail RPC`);
}

/** UI-only placement fields, stripped from what agents read through MCP. */
export function withoutPlacement<T extends Payload>(p: T): Omit<T, 'anchor' | 'links' | 'severity'> {
  const { anchor: _a, links: _l, severity: _s, ...rest } = p;
  return rest;
}
