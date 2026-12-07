import {
  EXPERIENCE_CATEGORY_LABEL,
  parseGatePayload,
  type AbsPath,
  type AgentMessagePayload,
  type AssignmentId,
  type AssignmentState,
  type BoardEvent,
  type ExperienceCategory,
  type ExperienceId,
  type ExperienceRecalledEventPayload,
  type ExperienceRecalledItem,
  type ExperienceScope,
  type ExperienceSystemEventPayload,
  type FieldRecordAutoConfirmedPayload,
  type FieldRecordId,
  type SeatId,
  type TurnCheckpointMarker,
  type TurnId,
  type UserMessagePayload,
} from '@swarmide/shared';
import { presentationOf, type AssignmentView, type BoardEventMeta } from '@swarmide/shared/v5';

const EXP_ACTIONS = new Set<ExperienceSystemEventPayload['action']>(['created', 'updated', 'expired']);
const EXP_SCOPES = new Set<ExperienceScope>(['shared', 'seat']);
const RECALL_MATCHED_BY = new Set<ExperienceRecalledItem['matchedBy']>(['path', 'fts']);
const ASK_USER_RECEIPT_TYPES = new Set(['ask_user_answer', 'ask_user_cancelled']);
const NON_MAINLINE_SYSTEM_TYPES = new Set([
  'auto_approval_summary', 'review_arbitration', 'review_check_result', 'delivery_check_prepared', 'delivery_check_failed',
  'delivery_preflight_failed',
]);

const isNonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isOptStr = (v: unknown): boolean => v === null || v === undefined || typeof v === 'string';
const isExpCategory = (v: unknown): v is ExperienceCategory =>
  typeof v === 'string' && Object.prototype.hasOwnProperty.call(EXPERIENCE_CATEGORY_LABEL, v);
const isExpScope = (v: unknown): v is ExperienceScope => typeof v === 'string' && EXP_SCOPES.has(v as ExperienceScope);

/** For validators that re-check wire payloads field by field before trusting them. */
export const payloadRecord = (payload: unknown): Record<string, unknown> | null =>
  payload && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : null;

function sysRecord(ev: BoardEventMeta, expectedType?: string): Record<string, unknown> | null {
  const p = ev.kind === 'system' ? payloadRecord(ev.payload) : null;
  if (!p) return null;
  if (expectedType !== undefined && p.type !== expectedType) return null;
  return p;
}

function systemPayloadType(ev: BoardEventMeta): string | null {
  const t = sysRecord(ev)?.type;
  return typeof t === 'string' ? t : null;
}

export function isImportantNotice(event: Pick<BoardEvent, 'kind' | 'payload'>): boolean {
  const severity = presentationOf(event.kind, event.payload)?.severity;
  return event.kind === 'system' && (severity === 'warn' || severity === 'error');
}

export const isDirectedSeatMessage = (ev: BoardEventMeta): boolean =>
  ev.kind === 'agent_message' && ev.from.kind === 'seat' && ev.to.some((id) => id !== (ev.from as { seatId: SeatId }).seatId);

export const isAutoApprovalSummary = (ev: BoardEventMeta): boolean => systemPayloadType(ev) === 'auto_approval_summary';

export function eventInvolvesSeat(ev: BoardEventMeta, seatId: SeatId): boolean {
  if ((ev.from.kind === 'seat' && ev.from.seatId === seatId) || ev.to.includes(seatId)) return true;
  if (ev.payload && typeof ev.payload === 'object') {
    const p = ev.payload as Record<string, unknown>;
    return p.checkerSeatId === seatId || p.authorSeatId === seatId || p.seatId === seatId || p.actorSeatId === seatId;
  }
  return false;
}

export function isMainlineTimelineEvent(ev: BoardEventMeta, leadSeatId: SeatId): boolean {
  const gate = ev.kind === 'gate' ? parseGatePayload(ev.payload) : null;
  if (gate) return !('decisionOwner' in gate && gate.decisionOwner === 'lead');
  if (ev.kind === 'user_message' || ev.kind === 'gate') return true;
  const exp = parseExperienceRecordedEvent(ev);
  if (exp) return exp.scope === 'shared' || exp.actorSeatId === leadSeatId;
  const recalled = parseExperienceRecalledEvent(ev);
  if (recalled) return recalled.seatId === leadSeatId;
  const sysType = systemPayloadType(ev);
  if (sysType && NON_MAINLINE_SYSTEM_TYPES.has(sysType)) return false;
  if (ev.kind === 'system') return true;
  if (ev.from.kind === 'kernel') return false;
  return ev.from.kind === 'seat' && ev.from.seatId === leadSeatId && ev.kind === 'agent_message' && !ev.to.some((id) => id !== leadSeatId);
}

export function parseExperienceRecordedEvent(ev: BoardEventMeta): ExperienceSystemEventPayload | null {
  const p = sysRecord(ev, 'experience_recorded');
  if (
    !p || !EXP_ACTIONS.has(p.action as ExperienceSystemEventPayload['action']) ||
    !isNonEmptyStr(p.entryId) || !isNonEmptyStr(p.projectDir) || !isExpScope(p.scope) ||
    !isOptStr(p.seatHandle) || !isExpCategory(p.category) ||
    typeof p.title !== 'string' || typeof p.actorSeatId !== 'string' || typeof p.actorHandle !== 'string'
  ) return null;
  return {
    type: 'experience_recorded',
    action: p.action as ExperienceSystemEventPayload['action'],
    entryId: p.entryId as ExperienceId,
    projectDir: p.projectDir as AbsPath,
    scope: p.scope,
    seatHandle: typeof p.seatHandle === 'string' ? p.seatHandle : null,
    category: p.category,
    title: p.title,
    ...(typeof p.undone === 'boolean' ? { undone: p.undone } : {}),
    ...(typeof p.undoneAt === 'number' ? { undoneAt: p.undoneAt } : {}),
    actorSeatId: p.actorSeatId as SeatId,
    actorHandle: p.actorHandle,
  };
}

function parseRecalledItem(raw: unknown): ExperienceRecalledItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (
    !isNonEmptyStr(r.id) || !isExpScope(r.scope) || !isOptStr(r.seatHandle) || !isExpCategory(r.category) ||
    typeof r.title !== 'string' || !RECALL_MATCHED_BY.has(r.matchedBy as ExperienceRecalledItem['matchedBy'])
  ) return null;
  return {
    id: r.id as ExperienceId, scope: r.scope,
    seatHandle: typeof r.seatHandle === 'string' ? r.seatHandle : null,
    category: r.category, title: r.title, matchedBy: r.matchedBy as ExperienceRecalledItem['matchedBy'],
  };
}

export function parseExperienceRecalledEvent(ev: BoardEventMeta): ExperienceRecalledEventPayload | null {
  const p = sysRecord(ev, 'experience_recalled');
  if (!p || !isNonEmptyStr(p.projectDir) || !isNonEmptyStr(p.seatId) || typeof p.seatHandle !== 'string' || !isOptStr(p.turnId) || !Array.isArray(p.entries)) return null;
  const seen = new Set<string>();
  const entries: ExperienceRecalledItem[] = [];
  for (const raw of p.entries) {
    const item = parseRecalledItem(raw);
    if (item && !seen.has(item.id)) { seen.add(item.id); entries.push(item); }
  }
  if (!entries.length) return null;
  return {
    type: 'experience_recalled', projectDir: p.projectDir as AbsPath, seatId: p.seatId as SeatId,
    seatHandle: p.seatHandle, turnId: typeof p.turnId === 'string' ? p.turnId : null, entries,
  };
}

export function parseFieldRecordAutoConfirmedEvent(ev: BoardEventMeta): FieldRecordAutoConfirmedPayload | null {
  const p = sysRecord(ev, 'field_record_auto_confirmed');
  if (!p || !Array.isArray(p.recordIds) || !p.recordIds.every(isNonEmptyStr)) return null;
  const records = Array.isArray(p.records)
    ? p.records.filter((r): r is FieldRecordAutoConfirmedPayload['records'][number] =>
        Boolean(r) && typeof r === 'object' && typeof (r as { id?: unknown }).id === 'string' &&
        typeof (r as { seatHandle?: unknown }).seatHandle === 'string' && typeof (r as { summary?: unknown }).summary === 'string')
    : [];
  const recordIds = [...new Set(p.recordIds as FieldRecordId[])];
  return {
    type: 'field_record_auto_confirmed', recordIds, records,
    undo: { method: 'fieldRecord/revoke', params: { recordIds } },
    ...(typeof p.revokedAt === 'number' ? { revokedAt: p.revokedAt } : {}),
  };
}

export const isExperienceRecordedEvent = (ev: BoardEventMeta): boolean => parseExperienceRecordedEvent(ev) !== null;

export function readCheckpointMarker(payload: unknown): TurnCheckpointMarker | null {
  if (!payload || typeof payload !== 'object') return null;
  const marker = (payload as AgentMessagePayload).checkpoint;
  return marker?.before === true || marker?.after === true ? marker : null;
}

export function isEmptyAgentMessage(ev: BoardEvent): boolean {
  if (ev.kind !== 'agent_message' || ev.body?.trim() || readCheckpointMarker(ev.payload)) return false;
  return (ev.payload as AgentMessagePayload | null)?.hasSteps !== true;
}

export type TurnPart =
  | { kind: 'steps'; ev: BoardEvent }
  | { kind: 'collab'; ev: BoardEvent }
  | { kind: 'notice'; ev: BoardEvent }
  | { kind: 'post'; ev: BoardEvent }
  | { kind: 'visible'; ev: BoardEvent };

export interface TurnTimelineItem {
  type: 'turn'; key: number; seatId: SeatId; turnId: TurnId | null; kernelTurnId: string | null; parts: TurnPart[]; final: BoardEvent | null;
}

export type TimelineItem =
  | { type: 'event'; ev: BoardEvent }
  /** Team activity between turns. Runs are split per assignment so each assignment reads as one row (V1 R-UI-2). */
  | { type: 'collab'; key: number; events: BoardEvent[]; assignmentId: AssignmentId | null }
  | TurnTimelineItem;

export const isSteeredUserPayload = (payload: unknown): boolean =>
  Boolean(payload && typeof payload === 'object' && (payload as UserMessagePayload).deliveryMode === 'steer');

function actorSeatOf(ev: BoardEventMeta): SeatId | null {
  if (ev.from.kind === 'seat') return ev.from.seatId;
  const p = ev.payload && typeof ev.payload === 'object' ? (ev.payload as Record<string, unknown>) : null;
  const id = p?.seatId ?? p?.actorSeatId ?? p?.authorSeatId;
  return typeof id === 'string' ? (id as SeatId) : null;
}

function turnMessagePayload(ev: BoardEventMeta, seatId: SeatId | null): AgentMessagePayload | null {
  if (ev.kind !== 'agent_message' || !(ev.kernelTurnId ?? ev.turnId) || ev.from.kind !== 'seat' || (seatId && ev.from.seatId !== seatId)) return null;
  const p = ev.payload as AgentMessagePayload | null | undefined;
  return p && typeof p === 'object' && (p.segment === true || p.turnEnd) ? p : null;
}

const isPlainNotice = (ev: BoardEventMeta): boolean =>
  ev.kind === 'system' && systemPayloadType(ev) === null && parseGatePayload(ev.payload) === null
  && !isImportantNotice(ev) && !isExperienceRecordedEvent(ev);

function inTurnPartKind(ev: BoardEventMeta, ownerSeatId: SeatId, ownedByTurn: boolean): TurnPart['kind'] {
  if (ev.kind === 'user_message') return 'visible';
  if (ownedByTurn && ev.kind === 'agent_message') return ev.to.some((id) => id !== ownerSeatId) ? 'collab' : 'post';
  if (!isMainlineTimelineEvent(ev, ownerSeatId)) return 'collab';
  return isPlainNotice(ev) ? 'notice' : 'visible';
}

function sameTurn(turn: TurnTimelineItem | null | undefined, event: BoardEventMeta): boolean {
  if (!turn) return false;
  if (event.kernelTurnId && turn.kernelTurnId) return event.kernelTurnId === turn.kernelTurnId;
  return event.turnId !== null && event.turnId === turn.turnId;
}

export function groupTimelineItems(
  events: BoardEvent[],
  ownerSeatId: SeatId,
  { foldOutsideTurns = true }: { foldOutsideTurns?: boolean } = {},
): TimelineItem[] {
  const items: TimelineItem[] = [];
  let open: TurnTimelineItem | null = null;
  for (const ev of events) {
    const turnMessage = turnMessagePayload(ev, ownerSeatId);
    if (turnMessage) {
      if (!open || !sameTurn(open, ev)) {
        open = { type: 'turn', key: ev.seq, seatId: ownerSeatId, turnId: ev.turnId, kernelTurnId: ev.kernelTurnId ?? null, parts: [], final: null };
        items.push(open);
      }
      open.turnId ??= ev.turnId;
      open.kernelTurnId ??= ev.kernelTurnId ?? null;
      open.parts.push({ kind: 'steps', ev });
      if (turnMessage.turnEnd) { open.final = ev; open = null; }
      continue;
    }
    if ((ev.kind === 'user_message' && isSteeredUserPayload(ev.payload)) || actorSeatOf(ev) === ownerSeatId) {
      const last = items[items.length - 1];
      const target = sameTurn(open, ev) ? open : last?.type === 'turn' && sameTurn(last, ev) ? last : null;
      if (target) { target.parts.push({ kind: inTurnPartKind(ev, ownerSeatId, true), ev }); continue; }
    }
    if (open) {
      if (ev.kind === 'user_message') open = null;
      else { open.parts.push({ kind: inTurnPartKind(ev, ownerSeatId, false), ev }); continue; }
    }
    if (!foldOutsideTurns || isMainlineTimelineEvent(ev, ownerSeatId)) { items.push({ type: 'event', ev }); continue; }
    const stretch: Extract<TimelineItem, { type: 'collab' }>[] = [];
    for (let i = items.length - 1; i >= 0 && items[i]!.type === 'collab'; i--) stretch.push(items[i] as Extract<TimelineItem, { type: 'collab' }>);
    const assignmentId = assignmentOf(ev);
    // A message without an assignment (a reviewer's note to the author, say) joins the one assignment whose
    // participants it involves; it gets a row of its own only when no single assignment matches.
    const shared = assignmentId ? [] : stretch.filter((run) => run.assignmentId && run.events.some((e) => sharesParticipant(e, ev)));
    const run = stretch.find((r) => r.assignmentId === assignmentId) ?? (shared.length === 1 ? shared[0]! : null);
    if (run) run.events.push(ev);
    else items.push({ type: 'collab', key: ev.seq, events: [ev], assignmentId });
  }
  return items;
}

function participants(ev: BoardEventMeta): SeatId[] {
  return [...(ev.from.kind === 'seat' ? [ev.from.seatId] : []), ...ev.to];
}

const sharesParticipant = (a: BoardEventMeta, b: BoardEventMeta): boolean => {
  const seats = new Set(participants(a));
  return participants(b).some((id) => seats.has(id));
};

/** The assignment a board event belongs to, from its typed payload (placement link first). */
export function assignmentOf(ev: BoardEventMeta): AssignmentId | null {
  const p = ev.payload && typeof ev.payload === 'object' ? ev.payload as { assignmentId?: unknown; links?: { assignment?: unknown } } : null;
  const id = p?.links?.assignment ?? p?.assignmentId;
  return typeof id === 'string' && id ? id as AssignmentId : null;
}

const ASSIGNMENT_STATE_LABEL: Record<AssignmentState, string> = {
  briefed: '待开始', working: '进行中', in_review: '审查中', changes_requested: '待修改',
  accepted: '已验收', escalated: '待裁决', cancelled: '已取消',
};

/**
 * What one run of an assignment's events amounts to, read from the assignment projection rather than the
 * events' text: the latest round the run touched, plus blockers cleared in earlier rounds.
 */
export function assignmentRunStatus(view: AssignmentView, seqs: ReadonlySet<number>): string {
  const has = (seq: number | null) => seq !== null && seqs.has(seq);
  const touched = view.rounds.filter((r) => has(r.preparedSeq) || has(r.requestSeq) || has(r.verdictSeq));
  const latest = touched[touched.length - 1];
  if (!latest) return view.handoffSeq !== null && seqs.has(view.handoffSeq) ? '已派活' : ASSIGNMENT_STATE_LABEL[view.state];
  const earlier = view.rounds.filter((r) => r.round < latest.round).reduce((n, r) => n + r.blockers, 0);
  if (has(latest.verdictSeq) && latest.verdict === 'approve') {
    return [`第 ${latest.round} 轮通过`, earlier > 0 ? `累计 ${earlier} 条阻断已清` : null].filter(Boolean).join(' · ');
  }
  if (has(latest.verdictSeq) && latest.verdict === 'changes_requested') return `第 ${latest.round} 轮退回 · ${latest.blockers} 条阻断`;
  if (has(latest.requestSeq)) return `提交第 ${latest.round} 轮审查`;
  return `准备第 ${latest.round} 轮验证`;
}

export function computeTurnTriggers(events: BoardEvent[]): Map<number, BoardEvent> {
  const bySeq = new Map(events.map((e) => [e.seq as number, e]));
  const out = new Map<number, BoardEvent>();
  const openTurn = new Map<SeatId, string>();
  for (const ev of events) {
    const p = turnMessagePayload(ev, null);
    if (!p) continue;
    const seat = (ev.from as { seatId: SeatId }).seatId;
    const turnId = (ev.kernelTurnId ?? ev.turnId)!;
    if (openTurn.get(seat) !== turnId) {
      const recorded = (p.triggerSeqs ?? []).map((q) => bySeq.get(q)).filter((e): e is BoardEvent => Boolean(e));
      const trigger = recorded[recorded.length - 1];
      if (trigger && trigger.kind !== 'user_message') out.set(ev.seq, trigger);
      openTurn.set(seat, turnId);
    }
    if (p.turnEnd) openTurn.delete(seat);
  }
  return out;
}

export interface SilentEventContext {
  decidedProposalSeqs: ReadonlySet<number>;
  escalationGateSeqs: ReadonlySet<number>;
  askUserGateSeqs?: ReadonlySet<number>;
  /** 已加载的 roster_change 卡序号；卡片自身已展示裁决结果，对应的决策回执静默。 */
  rosterGateSeqs?: ReadonlySet<number>;
}

export function askUserReceiptGateSeq(ev: BoardEventMeta): number | null {
  const p = sysRecord(ev);
  return p && typeof p.type === 'string' && ASK_USER_RECEIPT_TYPES.has(p.type) && typeof p.gateSeq === 'number' ? p.gateSeq : null;
}

export function isSilentTimelineEvent(ev: BoardEventMeta, ctx: SilentEventContext): boolean {
  const gate = ev.kind === 'gate' ? parseGatePayload(ev.payload) : null;
  if (gate) {
    if (gate.type === 'staffing_proposal') return gate.status === 'pending' || ctx.decidedProposalSeqs.has(ev.seq);
    if (gate.type === 'review_escalation') return gate.status === 'pending' && !gate.resolution;
    if (gate.type === 'roster_change') return gate.status === 'pending';
    if (gate.type === 'quota_blocked') return gate.status === 'pending';
    if (gate.type === 'field_record') return !gate.record.confirmedByUser;
    if (gate.type === 'ask_user') return gate.decisionOwner === 'lead' && gate.status === 'pending';
    return false;
  }
  if (presentationOf(ev.kind, ev.payload)?.form === 'hidden') return true;
  const p = sysRecord(ev);
  if (!p) return false;
  const askGate = askUserReceiptGateSeq(ev);
  if (askGate !== null) return ctx.askUserGateSeqs?.has(askGate) ?? false;
  if (p.type === 'roster_change_decision') return ctx.rosterGateSeqs?.has(Number(p.gateSeq)) ?? false;
  return p.type === 'review_escalation_decision' && ctx.escalationGateSeqs.has(Number(p.gateSeq));
}

export function selectShownTriggers(
  items: TimelineItem[],
  triggers: Map<number, BoardEvent>,
  isSilent: (ev: BoardEvent) => boolean = () => false,
): Map<number, BoardEvent> {
  const shown = new Map<number, BoardEvent>();
  let prev: BoardEvent | null = null;
  for (const item of items) {
    if (item.type === 'event' && isSilent(item.ev)) continue;
    const key = item.type === 'turn' ? item.parts.find((p) => p.kind === 'steps')?.ev.seq : item.type === 'event' ? item.ev.seq : undefined;
    const trigger = key !== undefined ? triggers.get(key) : undefined;
    if (key !== undefined && trigger && trigger !== prev) shown.set(key, trigger);
    prev = item.type === 'event' ? item.ev : item.type === 'turn' ? item.final ?? item.parts[item.parts.length - 1]?.ev ?? null : null;
  }
  return shown;
}

export type TimelineGap = 'none' | 'tight' | 'normal' | 'loose';

export function timelineGap(prev: TimelineItem | null, cur: TimelineItem): TimelineGap {
  if (!prev) return 'none';
  if (prev.type === 'collab' && cur.type === 'collab') return 'tight';
  if (prev.type === 'collab' || cur.type === 'collab') return 'normal';
  return cur.type === 'turn' && prev.type === 'turn' ? 'loose' : 'normal';
}

export const turnItemSeqs = (item: TurnTimelineItem): number[] => item.parts.map((p) => p.ev.seq);

export interface ReviewRequestInfo { round: number | null; sha: string | null; diffStat: string; }
export interface ReviewVerdictInfo { round: number | null; verdict: 'approve' | 'changes_requested' | null; blockerCount: number; suggestionCount: number; }
export type HandleOf = (id: SeatId) => string | undefined;

export function readReviewRequest(ev: BoardEvent): ReviewRequestInfo {
  const p = (ev.payload ?? {}) as { round?: unknown; deliverySha?: unknown; diffStat?: unknown };
  const round = typeof p.round === 'number' ? p.round : null;
  return { round, sha: isNonEmptyStr(p.deliverySha) ? p.deliverySha : null, diffStat: typeof p.diffStat === 'string' ? p.diffStat : '' };
}

export function readReviewVerdict(ev: BoardEvent): ReviewVerdictInfo {
  const p = (ev.payload ?? {}) as { round?: unknown; verdict?: unknown; blockers?: unknown; suggestions?: unknown };
  return {
    round: typeof p.round === 'number' ? p.round : null,
    verdict: p.verdict === 'approve' || p.verdict === 'changes_requested' ? p.verdict : null,
    blockerCount: Array.isArray(p.blockers) ? p.blockers.length : 0,
    suggestionCount: Array.isArray(p.suggestions) ? p.suggestions.length : 0,
  };
}

export const senderHandle = (ev: BoardEvent, handleOf: HandleOf): string =>
  ev.fromSnapshot?.handle ?? (ev.from.kind === 'seat' ? handleOf(ev.from.seatId) ?? '成员' : ev.from.kind === 'user' ? '用户' : '系统');

export const recipientHandles = (ev: BoardEvent, handleOf: HandleOf): string[] =>
  ev.to.map(handleOf).filter((h): h is string => Boolean(h));

export function handoffTitle(event: { payload: unknown }): string {
  const payload = payloadRecord(event.payload);
  return typeof payload?.title === 'string' ? payload.title : '';
}

export function summarizeReviewEvent(ev: BoardEvent, handleOf: HandleOf): string {
  const who = senderHandle(ev, handleOf);
  if (ev.kind === 'review_request') {
    const r = readReviewRequest(ev);
    return `${who} 提交${r.round ? `第 ${r.round} 轮` : ''}审查`;
  }
  const v = readReviewVerdict(ev);
  const round = v.round ? `第 ${v.round} 轮` : '';
  if (v.verdict === 'approve') return `${who} ${round ? `${round} ` : ''}审查通过`;
  if (v.verdict === 'changes_requested') return `${who} 退回${round ? ` ${round}` : ''} · ${v.blockerCount} 条阻断`;
  return `${who} 给出${round}审查结论`;
}

function walkCollabRun(events: BoardEvent[], handleOf: HandleOf) {
  const segments: string[] = [];
  const push = (s: string) => { if (segments[segments.length - 1] !== s) segments.push(s); };
  let blockers = 0;
  for (const ev of events) {
    if (ev.kind === 'review_request') {
      push(summarizeReviewEvent(ev, handleOf));
    } else if (ev.kind === 'review_verdict') {
      const v = readReviewVerdict(ev);
      const who = senderHandle(ev, handleOf);
      if (v.verdict === 'approve') push(`${who} 通过`);
      else if (v.verdict === 'changes_requested') { push(`${who} 退回`); blockers += v.blockerCount; }
      else push(`${who} 给出结论`);
    } else if (ev.kind === 'handoff') {
      const t = recipientHandles(ev, handleOf);
      push(t.length ? `派活 → ${t.map((x) => `@${x}`).join('、')}` : '派活');
    }
  }
  return { segments, blockers };
}

export function summarizeCollabRun(events: BoardEvent[], handleOf: HandleOf): string {
  if (events.length > 0 && events.every(isAutoApprovalSummary)) {
    const total = events.reduce((n, ev) => {
      const p = ev.payload as { sandboxTotal?: unknown; policyTotal?: unknown };
      return n + (Number(p.sandboxTotal) || 0) + (Number(p.policyTotal) || 0);
    }, 0);
    return `自动放行 ${total} 条命令`;
  }
  const { segments, blockers } = walkCollabRun(events, handleOf);
  if (segments.length === 0) {
    const handles: string[] = [];
    for (const ev of events) {
      for (const n of [...(ev.from.kind === 'seat' ? [senderHandle(ev, handleOf)] : []), ...recipientHandles(ev, handleOf)]) {
        if (!handles.includes(n)) handles.push(n);
      }
    }
    if (!handles.length) return `团队协作 · ${events.length} 条动态`;
    return `${handles.slice(0, 3).map((h) => `@${h}`).join('、')}${handles.length > 3 ? ' 等' : ''} 协作 · ${events.length} 条动态`;
  }
  return [segments[segments.length - 1]!, ...(blockers > 0 ? [`累计 ${blockers} 条阻断`] : []), `共 ${events.length} 条动态`].join(' · ');
}

export function describeCollabChain(events: BoardEvent[], handleOf: HandleOf): string {
  const segs = walkCollabRun(events, handleOf).segments;
  return (segs.length > 4 ? [...segs.slice(0, 3), '…', segs[segs.length - 1]!] : segs).join(' → ');
}
