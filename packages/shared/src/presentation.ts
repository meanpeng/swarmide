/**
 * Contract v5 · presentation declarations (pure data).
 * Every typed payload must appear here with its V1 form, primary anchor kind and default severity.
 * `satisfies Record<PresentationKey, …>` makes a missing entry a compile error; the desktop registry
 * mirrors the same keys exhaustively. See AGENTS.md「UI 契约」.
 */
import type { AnchorKind, Form, Severity } from './board/common';
import type { ReportDonePayload, HandoffPayload } from './board/collab';
import type { TurnMessagePayload } from './board/events';
import type { GateEventType } from './board/gates';
import type { SystemPayloadType } from './board/system';
import type { BoardEventKind } from './board/record';

export type PresentationKey =
  | 'user_message'
  | 'agent_message'
  | `agent_message:${TurnMessagePayload['type'] | ReportDonePayload['type']}`
  | `handoff:${HandoffPayload['type']}`
  | 'review_request'
  | 'review_verdict'
  | `gate:${GateEventType}`
  | `system:${SystemPayloadType}`;

export interface Presentation {
  form: Form;
  anchor: AnchorKind;
  severity: Severity;
  /** Form used when a gate is owned by the lead (full-access mode): it becomes a process row, not a decision card. */
  leadOwnedForm?: Form;
  /** Overrides the per-form budget for payloads that legitimately carry structured evidence. */
  budgetBytes?: number;
}

const p = (form: Form, anchor: AnchorKind, severity: Severity = 'info', extra: Pick<Presentation, 'leadOwnedForm' | 'budgetBytes'> = {}): Presentation =>
  ({ form, anchor, severity, ...extra });
const LEAD_PROCESS = { leadOwnedForm: 'process' } as const;
const EVIDENCE_BUDGET = 64 * 1024;
const EVIDENCE = { budgetBytes: EVIDENCE_BUDGET };

export const PRESENTATION = {
  user_message: p('message', 'task'),
  agent_message: p('message', 'task'),
  'agent_message:turn_message': p('message', 'turn'),
  'agent_message:report_done': p('process', 'assignment', 'info', EVIDENCE),
  'handoff:handoff': p('process', 'turn'),
  'handoff:assign': p('process', 'assignment'),
  'handoff:review_round_feedback': p('process', 'assignment', 'info', EVIDENCE),
  'handoff:work_resume': p('process', 'assignment'),
  'handoff:review_resume': p('process', 'assignment'),
  'handoff:delivery_check_failed': p('process', 'assignment', 'warn', EVIDENCE),
  'handoff:delivery_preflight_failed': p('process', 'assignment', 'warn', EVIDENCE),
  review_request: p('process', 'assignment', 'info', EVIDENCE),
  review_verdict: p('process', 'assignment', 'info', EVIDENCE),

  'gate:staffing_proposal': p('decision', 'gate', 'info', LEAD_PROCESS),
  'gate:roster_change': p('decision', 'gate', 'info', LEAD_PROCESS),
  'gate:review_escalation': p('decision', 'gate', 'warn', LEAD_PROCESS),
  'gate:ask_user': p('decision', 'gate', 'info', LEAD_PROCESS),
  'gate:quota_blocked': p('decision', 'gate', 'error', LEAD_PROCESS),
  'gate:merge_preview': p('decision', 'gate'),
  'gate:dispute': p('process', 'assignment', 'info', EVIDENCE),
  'gate:pingpong_paused': p('process', 'task', 'warn'),

  'system:experience_recalled': p('process', 'turn'),
  'system:experience_recorded': p('process', 'turn'),
  'system:auto_approval_summary': p('process', 'turn', 'info', EVIDENCE),
  'system:delivery_check_prepared': p('hidden', 'assignment'),
  'system:review_check_result': p('process', 'assignment', 'info', EVIDENCE),
  'system:review_arbitration': p('process', 'assignment'),
  'system:integration_conflict': p('process', 'assignment', 'error'),
  'system:review_escalation_decision': p('process', 'gate'),
  'system:staffing_decision': p('process', 'gate'),
  'system:roster_change_decision': p('process', 'gate'),
  'system:quota_blocked_decision': p('process', 'gate'),
  'system:ask_user_answer': p('process', 'gate', 'info', EVIDENCE),
  'system:ask_user_cancelled': p('process', 'gate'),
  'system:integration_check_result': p('process', 'task', 'info', EVIDENCE),
  'system:merge_applied': p('process', 'task'),
  'system:merge_needs_reconcile': p('process', 'task', 'error'),
  'system:checkpoint_rollback': p('process', 'task'),
  'system:checkpoint_fork': p('process', 'task'),
  'system:seat_revised': p('process', 'task', 'info', EVIDENCE),
  'system:seat_renamed': p('process', 'task'),
  'system:request_staff': p('process', 'task', 'warn'),
  'system:context_reset': p('process', 'task'),
  'system:member_failure': p('process', 'task', 'error'),
  'system:stall': p('process', 'task', 'warn'),
  'system:foreign_commit': p('process', 'turn', 'warn'),
  'system:context_compact_requested': p('process', 'task'),
  'system:lead_full_access_handover': p('process', 'task'),
  'system:quota_retry_failed': p('process', 'gate', 'error'),
  'system:workspace_member_dismissed': p('process', 'task'),
  'system:workspace_member_revised': p('process', 'task'),
} as const satisfies Record<PresentationKey, Presentation>;

/** Classifies the event using its kind and the payload tag. */
export function presentationKeyOf(kind: BoardEventKind, payload: unknown): PresentationKey | undefined {
  const tag = payload && typeof payload === 'object' && 'type' in payload && typeof payload.type === 'string'
    ? payload.type : undefined;
  const key = kind === 'user_message' || kind === 'review_request' || kind === 'review_verdict' || (kind === 'agent_message' && payload == null)
    ? kind : `${kind}:${tag ?? ''}`;
  return Object.hasOwn(PRESENTATION, key) ? key as PresentationKey : undefined;
}

export function presentationOf(kind: BoardEventKind, payload: unknown): Presentation | undefined {
  const key = presentationKeyOf(kind, payload);
  return key ? PRESENTATION[key] : undefined;
}

/**
 * Payload size budgets per form (bytes of serialized payload in `board/page`). Steps and raw long logs are
 * never allowed in `board/page`; anything larger goes through a detail RPC. Enforced when the kernel appends
 * to the board (`assertPayloadBudget`); decision cards and evidence-carrying rows get `EVIDENCE_BUDGET`.
 */
export const PAYLOAD_BUDGET: Readonly<Record<Form, number>> = {
  message: 8 * 1024,
  process: 8 * 1024,
  decision: EVIDENCE_BUDGET,
  hidden: 8 * 1024,
};

export const payloadBudgetFor = (key: PresentationKey): number => {
  const entry: Presentation = PRESENTATION[key];
  return entry.budgetBytes ?? PAYLOAD_BUDGET[entry.form];
};

/** Serialized size of a payload as it travels in `board/page` (UTF-8 bytes of its JSON). */
export function payloadBytes(payload: unknown): number {
  const json = JSON.stringify(payload ?? null);
  let bytes = 0;
  for (let i = 0; i < json.length; i++) {
    const c = json.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < json.length) { bytes += 4; i++; }
    else bytes += 3;
  }
  return bytes;
}

/** Clips a JSON string to a serialized byte budget, including quotes and escape sequences. */
export function clipPayloadText(value: string, bytes: number, tail = false): string {
  if (payloadBytes(value) <= bytes) return value;
  const mark = '…';
  if (bytes < payloadBytes(mark)) return '';
  const bound = Math.min(value.length, bytes);
  let start = tail ? value.length - bound : 0;
  let end = tail ? value.length : bound;
  if (start > 0 && /[\uD800-\uDBFF]/.test(value[start - 1]!) && /[\uDC00-\uDFFF]/.test(value[start]!)) start++;
  if (end < value.length && /[\uD800-\uDBFF]/.test(value[end - 1]!) && /[\uDC00-\uDFFF]/.test(value[end]!)) end--;
  const edge = value.slice(start, end);
  const points = Array.from(edge);
  const clip = (count: number) => tail ? mark + points.slice(points.length - count).join('') : points.slice(0, count).join('') + mark;
  let low = 0, high = points.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (payloadBytes(clip(mid)) <= bytes) low = mid;
    else high = mid - 1;
  }
  return clip(low);
}
