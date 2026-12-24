/**
 * Contract v5 · presentation declarations (pure data).
 * Every typed payload must appear here with its V1 form, primary anchor kind and default severity.
 * `satisfies Record<PresentationKey, …>` makes a missing entry a compile error; the desktop registry
 * mirrors the same keys exhaustively. See AGENTS.md「UI 契约」.
 */
import type { Anchor, AnchorKind, Form, Severity } from './board/common';
import type { ReportDonePayload, HandoffPayload } from './board/collab';
import type { BoardEventMeta, HarnessIssuePayload, TurnMessagePayload } from './board/events';
import type { GateEventType } from './board/gates';
import type { SystemPayloadType } from './board/system';
import type { BoardEventKind } from './board/record';

export type PresentationKey =
  | 'user_message'
  | 'agent_message'
  | `agent_message:${TurnMessagePayload['type'] | ReportDonePayload['type'] | HarnessIssuePayload['type']}`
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
  /** How a row outside a turn appears in the main timeline. */
  timeline?: 'standalone' | 'collaboration' | 'lead_message' | 'lead_activity' | 'shared_experience';
  /** For messages that carry their turn identity in the event envelope. */
  usesTurnIdentity?: boolean;
  /** Overrides the per-form budget for payloads that legitimately carry structured evidence. */
  budgetBytes?: number;
}

const p = (
  form: Form,
  anchor: AnchorKind,
  severity: Severity = 'info',
  extra: Omit<Presentation, 'form' | 'anchor' | 'severity'> = {},
): Presentation => ({ form, anchor, severity, ...extra });
const LEAD_PROCESS = { leadOwnedForm: 'process' } as const;
const EVIDENCE_BUDGET = 64 * 1024;
const EVIDENCE = { budgetBytes: EVIDENCE_BUDGET };

export const PRESENTATION = {
  user_message: p('message', 'task', 'info', { usesTurnIdentity: true }),
  agent_message: p('message', 'task', 'info', { timeline: 'lead_message', usesTurnIdentity: true }),
  'agent_message:turn_message': p('message', 'turn', 'info', { timeline: 'lead_message', usesTurnIdentity: true }),
  'agent_message:report_done': p('process', 'assignment', 'info', { ...EVIDENCE, timeline: 'lead_message' }),
  'agent_message:harness_issue': p('message', 'task', 'warn', { timeline: 'lead_message' }),
  'handoff:handoff': p('process', 'turn', 'info', { timeline: 'collaboration' }),
  'handoff:assign': p('process', 'assignment'),
  'handoff:review_round_feedback': p('process', 'assignment', 'info', EVIDENCE),
  'handoff:work_resume': p('process', 'assignment'),
  'handoff:review_resume': p('process', 'assignment'),
  'handoff:delivery_preflight_failed': p('process', 'assignment', 'warn', EVIDENCE),
  review_request: p('process', 'assignment', 'info', EVIDENCE),
  review_verdict: p('process', 'assignment', 'info', EVIDENCE),

  'gate:staffing_proposal': p('decision', 'gate', 'info', LEAD_PROCESS),
  'gate:review_escalation': p('decision', 'gate', 'warn', LEAD_PROCESS),
  'gate:ask_user': p('decision', 'gate', 'info', LEAD_PROCESS),
  'gate:quota_blocked': p('decision', 'gate', 'error', LEAD_PROCESS),
  'gate:merge_preview': p('decision', 'gate'),
  'gate:dispute': p('process', 'assignment', 'info', { ...EVIDENCE, timeline: 'standalone' }),

  'system:experience_recalled': p('process', 'turn', 'info', { timeline: 'lead_activity' }),
  'system:experience_recorded': p('process', 'turn', 'info', { timeline: 'shared_experience' }),
  'system:auto_approval_summary': p('process', 'turn', 'info', { ...EVIDENCE, timeline: 'collaboration' }),
  'system:delivery_verification_interrupted': p('process', 'assignment', 'warn'),
  'system:delivery_verification_started': p('hidden', 'assignment'),
  'system:integration_conflict': p('process', 'assignment', 'error'),
  'system:review_escalation_decision': p('process', 'gate'),
  'system:arbitration_pending': p('process', 'assignment', 'warn'),
  'system:arbitration_decision': p('process', 'assignment', 'info', EVIDENCE),
  'system:assignment_cancelled': p('process', 'assignment'),
  'system:assignment_checkers_bound': p('process', 'assignment'),
  'system:arbitration_overdue': p('process', 'assignment', 'warn'),
  'system:staffing_decision': p('process', 'gate'),
  'system:quota_blocked_decision': p('process', 'gate'),
  'system:ask_user_answer': p('process', 'gate', 'info', EVIDENCE),
  'system:ask_user_cancelled': p('process', 'gate'),
  'system:integration_check_result': p('process', 'task', 'info', EVIDENCE),
  'system:merge_applied': p('process', 'task'),
  'system:merge_needs_reconcile': p('process', 'task', 'error'),
  'system:checkpoint_rollback': p('process', 'task'),
  'system:checkpoint_fork': p('process', 'task'),
  'system:isolated_worktree': p('process', 'task'),
  'system:isolated_worktree_rebuilt': p('process', 'task'),
  'system:seat_renamed': p('process', 'task'),
  'system:context_reset': p('process', 'task'),
  'system:member_stopped': p('process', 'task', 'warn'),
  'system:command_request': p('process', 'assignment', 'warn'),
  'system:command_claim': p('process', 'assignment'),
  'system:command_response': p('process', 'assignment', 'info', EVIDENCE),
  'system:stall': p('process', 'task', 'warn'),
  'system:environment_failed': p('process', 'task', 'warn'),
  'system:environment_ready': p('process', 'task'),
  'system:foreign_commit': p('process', 'turn', 'warn'),
  'system:context_compact_requested': p('process', 'task'),
  'system:context_compacted': p('process', 'task'),
  'system:context_compact_failed': p('process', 'task', 'warn'),
  'system:account_switched': p('process', 'task'),
  'system:quota_retry_failed': p('process', 'gate', 'error'),
  'system:workspace_member_dismissed': p('process', 'task'),
  'system:seat_resumed': p('process', 'task'),
  'system:seat_resume_blocked': p('process', 'task', 'warn'),
} as const satisfies Record<PresentationKey, Presentation>;

/** Classifies the event using its kind and the payload tag. */
export function presentationKeyOf(kind: BoardEventKind, payload: unknown): PresentationKey | undefined {
  const tag = payload && typeof payload === 'object' && 'type' in payload && typeof payload.type === 'string' ? payload.type : undefined;
  const key =
    kind === 'user_message' || kind === 'review_request' || kind === 'review_verdict' || (kind === 'agent_message' && payload == null)
      ? kind
      : `${kind}:${tag ?? ''}`;
  return Object.hasOwn(PRESENTATION, key) ? (key as PresentationKey) : undefined;
}

export function presentationOf(kind: BoardEventKind, payload: unknown): Presentation | undefined {
  const key = presentationKeyOf(kind, payload);
  return key ? PRESENTATION[key] : undefined;
}

/** Canonical presentation position. Links and the engine-native turn ID are informational. */
export function presentationAnchorOf(event: BoardEventMeta): Anchor {
  const decl = presentationOf(event.kind, event.payload);
  const payload = event.payload;
  if (payload && 'anchor' in payload && payload.anchor) return payload.anchor;
  if (decl?.usesTurnIdentity && event.kernelTurnId) return { turn: event.kernelTurnId };
  if (event.kind === 'gate' && decl?.anchor === 'gate') return { gate: event.seq };
  return { task: true };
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
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < json.length) {
      bytes += 4;
      i++;
    } else bytes += 3;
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
  const clip = (count: number) => (tail ? mark + points.slice(points.length - count).join('') : points.slice(0, count).join('') + mark);
  let low = 0,
    high = points.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (payloadBytes(clip(mid)) <= bytes) low = mid;
    else high = mid - 1;
  }
  return clip(low);
}
