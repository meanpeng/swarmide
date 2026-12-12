import { payloadBudgetFor, payloadBytes, presentationKeyOf, type BoardEventKind } from '@swarmide/shared';
import { storedTurnMessage, turnMessageProjection } from './turn-message';

export { withPlacement } from './board-placement';

type Payload = Record<string, unknown>;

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
