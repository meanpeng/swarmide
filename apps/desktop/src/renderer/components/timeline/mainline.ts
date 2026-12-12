import {
  EXPERIENCE_CATEGORY_LABEL,
  presentationAnchorOf,
  presentationOf,
  type AbsPath,
  type Anchor,
  type TurnMessagePayload,
  type AssignmentId,
  type AssignmentState,
  type AssignmentView,
  type BoardEvent,
  type BoardEventMeta,
  type KernelTurnId,
  type ExperienceCategory,
  type ExperienceId,
  type ExperienceRecalledEventPayload,
  type ExperienceRecalledItem,
  type ExperienceScope,
  type ExperienceSystemEventPayload,
  type MemberId,
  type SeatId,
  type TurnCheckpointMarker,
  type TurnId,
  type UserMessagePayload,
} from '@swarmide/shared';

const EXP_ACTIONS = new Set<ExperienceSystemEventPayload['action']>(['created', 'updated', 'expired']);
const EXP_SCOPES = new Set<ExperienceScope>(['shared', 'seat']);
const RECALL_MATCHED_BY = new Set<ExperienceRecalledItem['matchedBy']>(['path', 'fts']);
const ASK_USER_RECEIPT_TYPES = new Set(['ask_user_answer', 'ask_user_cancelled']);
const isNonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isOptStr = (v: unknown): boolean => v === null || v === undefined || typeof v === 'string';
const isExpCategory = (v: unknown): v is ExperienceCategory =>
  typeof v === 'string' && Object.prototype.hasOwnProperty.call(EXPERIENCE_CATEGORY_LABEL, v);
const isExpScope = (v: unknown): v is ExperienceScope => typeof v === 'string' && EXP_SCOPES.has(v as ExperienceScope);

/** For validators that re-check wire payloads field by field before trusting them. */
const payloadRecord = (payload: unknown): Record<string, unknown> | null =>
  payload && typeof payload === 'object' && !Array.isArray(payload) ? (payload as Record<string, unknown>) : null;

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

export function isImportantNotice(event: BoardEventMeta): boolean {
  if (event.kind === 'system' && event.payload?.type === 'integration_check_result')
    return event.payload.results.some((result) => result.status !== 'passed');
  const severity = presentationOf(event.kind, event.payload)?.severity;
  return event.kind === 'system' && (severity === 'warn' || severity === 'error');
}

export const isDirectedSeatMessage = (ev: BoardEventMeta): boolean =>
  ev.kind === 'agent_message' && ev.from.kind === 'seat' && ev.to.some((id) => id !== (ev.from as { seatId: SeatId }).seatId);

export const isAutoApprovalSummary = (ev: BoardEventMeta): boolean => systemPayloadType(ev) === 'auto_approval_summary';

export function eventInvolvesSeat(ev: BoardEventMeta, seatId: SeatId, assignments?: ReadonlyMap<AssignmentId, AssignmentView>): boolean {
  if ((ev.from.kind === 'seat' && ev.from.seatId === seatId) || ev.to.includes(seatId)) return true;
  if (
    ev.kind === 'review_verdict' ||
    (ev.kind === 'system' && (ev.payload?.type === 'arbitration_decision' || ev.payload?.type === 'integration_check_result'))
  ) {
    const id = ev.payload && 'assignmentId' in ev.payload ? ev.payload.assignmentId : undefined;
    if (id && assignments?.get(id)?.authorSeatId === seatId) return true;
  }
  if (ev.payload && typeof ev.payload === 'object') {
    const p = ev.payload as Record<string, unknown>;
    return p.checkerSeatId === seatId || p.authorSeatId === seatId || p.seatId === seatId || p.actorSeatId === seatId;
  }
  return false;
}

export function isMainlineTimelineEvent(ev: BoardEventMeta, leadSeatId: SeatId): boolean {
  const decl = presentationOf(ev.kind, ev.payload);
  const anchor = presentationAnchorOf(ev);
  if (decl?.form === 'hidden') return false;
  if (
    ev.kind !== 'gate' &&
    (decl?.severity === 'warn' || decl?.severity === 'error') &&
    !(ev.kind === 'system' && ev.payload.type === 'command_request')
  )
    return true;
  if ('assignment' in anchor) return false;
  if (decl?.leadOwnedForm === 'process' && ev.kind === 'gate' && 'decisionOwner' in ev.payload && ev.payload.decisionOwner === 'lead')
    return false;
  switch (decl?.timeline) {
    case 'standalone':
      return true;
    case 'collaboration':
      return false;
    case 'lead_message':
      return ev.from.kind === 'seat' && ev.from.seatId === leadSeatId && !isDirectedSeatMessage(ev);
    case 'lead_activity':
      return ev.kind === 'system' && ev.payload.type === 'experience_recalled' && ev.payload.seatId === leadSeatId;
    case 'shared_experience':
      return (
        ev.kind === 'system' &&
        ev.payload.type === 'experience_recorded' &&
        (ev.payload.scope === 'shared' || ev.payload.actorSeatId === leadSeatId)
      );
    default:
      return decl ? decl.anchor !== 'assignment' : ev.kind === 'system' || ev.kind === 'gate';
  }
}

export function parseExperienceRecordedEvent(ev: BoardEventMeta): ExperienceSystemEventPayload | null {
  const p = sysRecord(ev, 'experience_recorded');
  if (
    !p ||
    !EXP_ACTIONS.has(p.action as ExperienceSystemEventPayload['action']) ||
    !isNonEmptyStr(p.entryId) ||
    !isNonEmptyStr(p.projectDir) ||
    !isExpScope(p.scope) ||
    !isOptStr(p.memberId) ||
    !isOptStr(p.seatHandle) ||
    !isExpCategory(p.category) ||
    typeof p.title !== 'string' ||
    typeof p.actorSeatId !== 'string' ||
    typeof p.actorHandle !== 'string'
  )
    return null;
  return {
    type: 'experience_recorded',
    action: p.action as ExperienceSystemEventPayload['action'],
    entryId: p.entryId as ExperienceId,
    memberId: typeof p.memberId === 'string' ? (p.memberId as MemberId) : null,
    projectDir: p.projectDir as AbsPath,
    scope: p.scope,
    seatHandle: typeof p.seatHandle === 'string' ? p.seatHandle : null,
    category: p.category,
    title: p.title,
    ...(p.pendingApproval === true ? { pendingApproval: true } : {}),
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
    !isNonEmptyStr(r.id) ||
    !isExpScope(r.scope) ||
    !isOptStr(r.seatHandle) ||
    !isExpCategory(r.category) ||
    typeof r.title !== 'string' ||
    !RECALL_MATCHED_BY.has(r.matchedBy as ExperienceRecalledItem['matchedBy'])
  )
    return null;
  return {
    id: r.id as ExperienceId,
    scope: r.scope,
    seatHandle: typeof r.seatHandle === 'string' ? r.seatHandle : null,
    category: r.category,
    title: r.title,
    matchedBy: r.matchedBy as ExperienceRecalledItem['matchedBy'],
  };
}

export function parseExperienceRecalledEvent(ev: BoardEventMeta): ExperienceRecalledEventPayload | null {
  const p = sysRecord(ev, 'experience_recalled');
  if (
    !p ||
    !isNonEmptyStr(p.projectDir) ||
    !isNonEmptyStr(p.seatId) ||
    typeof p.seatHandle !== 'string' ||
    !isOptStr(p.turnId) ||
    !Array.isArray(p.entries)
  )
    return null;
  const seen = new Set<string>();
  const entries: ExperienceRecalledItem[] = [];
  for (const raw of p.entries) {
    const item = parseRecalledItem(raw);
    if (item && !seen.has(item.id)) {
      seen.add(item.id);
      entries.push(item);
    }
  }
  if (!entries.length) return null;
  return {
    type: 'experience_recalled',
    projectDir: p.projectDir as AbsPath,
    seatId: p.seatId as SeatId,
    seatHandle: p.seatHandle,
    turnId: typeof p.turnId === 'string' ? p.turnId : null,
    entries,
  };
}

export const isExperienceRecordedEvent = (ev: BoardEventMeta): boolean => parseExperienceRecordedEvent(ev) !== null;

export function readCheckpointMarker(payload: unknown): TurnCheckpointMarker | null {
  if (!payload || typeof payload !== 'object') return null;
  const marker = (payload as TurnMessagePayload).checkpoint;
  return marker?.before === true || marker?.after === true ? marker : null;
}

export function isEmptyAgentMessage(ev: BoardEvent): boolean {
  if (
    ev.kind !== 'agent_message' ||
    ev.body?.trim() ||
    readCheckpointMarker(ev.payload) ||
    (ev.payload?.type === 'turn_message' && ev.payload.turnEnd && ev.payload.turnEnd.stopReason !== 'end_turn')
  )
    return false;
  return (ev.payload as TurnMessagePayload | null)?.hasSteps !== true;
}

export type TurnPart =
  | { kind: 'steps'; ev: BoardEvent }
  | { kind: 'collab'; ev: BoardEvent }
  | { kind: 'notice'; ev: BoardEvent }
  | { kind: 'post'; ev: BoardEvent }
  | { kind: 'visible'; ev: BoardEvent };

export interface TurnTimelineItem {
  type: 'turn';
  key: number;
  seatId: SeatId;
  turnId: TurnId | null;
  kernelTurnId: string | null;
  parts: TurnPart[];
  final: BoardEvent | null;
}

export type TimelineItem =
  | { type: 'event'; ev: BoardEvent }
  /** Team activity between turns. Runs are split per assignment so each assignment reads as one row (V1 R-UI-2). */
  | { type: 'collab'; key: number; events: BoardEvent[]; assignmentId: AssignmentId | null }
  | TurnTimelineItem;

export const isSteeredUserPayload = (payload: unknown): boolean =>
  Boolean(payload && typeof payload === 'object' && (payload as UserMessagePayload).deliveryMode === 'steer');

function turnMessagePayload(ev: BoardEventMeta, seatId: SeatId | null): TurnMessagePayload | null {
  return ev.kind === 'agent_message' &&
    ev.kernelTurnId &&
    ev.payload?.type === 'turn_message' &&
    ev.from.kind === 'seat' &&
    (!seatId || ev.from.seatId === seatId)
    ? ev.payload
    : null;
}

function inTurnPartKind(ev: BoardEventMeta, ownerSeatId: SeatId): TurnPart['kind'] {
  if (ev.kind === 'agent_message' && ev.payload?.type === 'harness_issue') return 'visible';
  if (ev.kind === 'agent_message') return isDirectedSeatMessage(ev) ? 'collab' : 'post';
  if (!isMainlineTimelineEvent(ev, ownerSeatId)) return 'collab';
  return 'visible';
}

function anchorKey(anchor: Anchor): string {
  if ('assignment' in anchor) return `assignment:${anchor.assignment}`;
  if ('turn' in anchor) return `turn:${anchor.turn}`;
  if ('gate' in anchor) return `gate:${anchor.gate}`;
  return 'task';
}

export function groupTimelineItems(
  events: BoardEvent[],
  ownerSeatId: SeatId,
  {
    foldOutsideTurns = true,
    pointerSeqs,
  }: {
    foldOutsideTurns?: boolean;
    /** Records that stay at their own time point: they join a run only when it is the latest item. */
    pointerSeqs?: ReadonlySet<number>;
  } = {},
): TimelineItem[] {
  const items: TimelineItem[] = [];
  // A recall can be anchored before the first step is emitted. Look up rendered turns first so that
  // the anchor applies in both directions and does not accidentally attach to another running turn.
  const ownerTurns = new Set(events.flatMap((ev) => (ev.kernelTurnId && turnMessagePayload(ev, ownerSeatId) ? [ev.kernelTurnId] : [])));
  const turns = new Map<KernelTurnId, TurnTimelineItem>();
  const runs = new Map<string, Extract<TimelineItem, { type: 'collab' }>>();
  for (const ev of events) {
    if (presentationOf(ev.kind, ev.payload)?.form === 'hidden') continue;
    const anchor = presentationAnchorOf(ev);
    if ('turn' in anchor && ownerTurns.has(anchor.turn)) {
      let turn = turns.get(anchor.turn);
      if (!turn) {
        turn = {
          type: 'turn',
          key: ev.seq,
          seatId: ownerSeatId,
          turnId: null,
          kernelTurnId: anchor.turn,
          parts: [],
          final: null,
        };
        items.push(turn);
        runs.clear();
        turns.set(anchor.turn, turn);
      }
      const turnMessage = turnMessagePayload(ev, ownerSeatId);
      if (turnMessage) {
        turn.turnId ??= ev.turnId;
        turn.parts.push({ kind: 'steps', ev });
        if (turnMessage.turnEnd) turn.final = ev;
      } else {
        turn.parts.push({ kind: inTurnPartKind(ev, ownerSeatId), ev });
      }
      continue;
    }
    if (!foldOutsideTurns || isMainlineTimelineEvent(ev, ownerSeatId)) {
      items.push({ type: 'event', ev });
      runs.clear();
      continue;
    }
    const key = anchorKey(anchor);
    const run = runs.get(key);
    if (run && (!pointerSeqs?.has(ev.seq) || run === items.at(-1))) {
      run.events.push(ev);
      continue;
    }
    const assignmentId = 'assignment' in anchor ? anchor.assignment : null;
    const next: Extract<TimelineItem, { type: 'collab' }> = { type: 'collab', key: ev.seq, events: [ev], assignmentId };
    items.push(next);
    runs.set(key, next);
  }
  return items;
}

/** An event belongs to an assignment run only when its primary anchor names that assignment. */
export function assignmentOf(ev: BoardEventMeta): AssignmentId | null {
  const anchor = presentationAnchorOf(ev);
  return 'assignment' in anchor ? anchor.assignment : null;
}

export const ASSIGNMENT_STATE_LABEL: Record<AssignmentState, string> = {
  working: '进行中',
  verifying: '检查中',
  in_review: '审查中',
  changes_requested: '待修改',
  arbitrating: '主控仲裁中',
  needs_user: '等你决定',
  accepted: '已验收',
  cancelled: '已取消',
};

/** The seat's open assignment (latest one not accepted or cancelled): its brief and the member row's status. */
export function currentAssignmentOf(assignments: readonly AssignmentView[], seatId: SeatId): AssignmentView | null {
  return assignments.findLast((a) => a.authorSeatId === seatId && a.state !== 'cancelled' && a.state !== 'accepted') ?? null;
}

/**
 * What one run of an assignment's events amounts to, read from the assignment projection rather than the
 * events' text: the latest round the run touched, plus blockers cleared in earlier rounds.
 */
export function assignmentRunStatus(view: AssignmentView, seqs: ReadonlySet<number>): string {
  const has = (seq: number | null) => seq !== null && seqs.has(seq);
  const touched = view.rounds.filter((r) => has(r.requestSeq) || has(r.verdictSeq));
  const latest = touched[touched.length - 1];
  if (!latest) return view.handoffSeq !== null && seqs.has(view.handoffSeq) ? '已派活' : ASSIGNMENT_STATE_LABEL[view.state];
  if (has(latest.verdictSeq) && latest.verdict === 'approve') {
    return [`第 ${latest.round} 轮通过`, latest.earlierBlockers > 0 ? `累计 ${latest.earlierBlockers} 条阻断已清` : null]
      .filter(Boolean)
      .join(' · ');
  }
  if (has(latest.verdictSeq) && latest.verdict === 'changes_requested') return `第 ${latest.round} 轮退回 · ${latest.blockers} 条阻断`;
  return `提交第 ${latest.round} 轮审查`;
}

export function computeTurnTriggers(events: BoardEvent[]): Map<number, BoardEvent> {
  const bySeq = new Map(events.map((e) => [e.seq as number, e]));
  const out = new Map<number, BoardEvent>();
  const openTurn = new Map<SeatId, string>();
  for (const ev of events) {
    const p = turnMessagePayload(ev, null);
    if (!p) continue;
    const seat = (ev.from as { seatId: SeatId }).seatId;
    const turnId = ev.kernelTurnId!;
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
}

export function askUserReceiptGateSeq(ev: BoardEventMeta): number | null {
  const p = sysRecord(ev);
  return p && typeof p.type === 'string' && ASK_USER_RECEIPT_TYPES.has(p.type) && typeof p.gateSeq === 'number' ? p.gateSeq : null;
}

export function isSilentTimelineEvent(ev: BoardEventMeta, ctx: SilentEventContext): boolean {
  const gate = ev.kind === 'gate' ? ev.payload : null;
  if (gate) {
    if (gate.type === 'staffing_proposal') return gate.status === 'pending' || ctx.decidedProposalSeqs.has(ev.seq);
    if (gate.type === 'review_escalation') return gate.status === 'pending';
    if (gate.type === 'quota_blocked') return gate.status === 'pending';
    if (gate.type === 'ask_user') return gate.decisionOwner === 'lead' && gate.status === 'pending';
    return false;
  }
  if (presentationOf(ev.kind, ev.payload)?.form === 'hidden') return true;
  const p = sysRecord(ev);
  if (!p) return false;
  const askGate = askUserReceiptGateSeq(ev);
  if (askGate !== null) return ctx.askUserGateSeqs?.has(askGate) ?? false;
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
    prev = item.type === 'event' ? item.ev : item.type === 'turn' ? (item.final ?? item.parts[item.parts.length - 1]?.ev ?? null) : null;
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

export interface ReviewRequestInfo {
  round: number | null;
  sha: string | null;
  diffStat: string;
}
export interface ReviewVerdictInfo {
  round: number | null;
  verdict: 'approve' | 'changes_requested' | null;
  blockerCount: number;
  suggestionCount: number;
}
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
  ev.fromSnapshot?.handle ?? (ev.from.kind === 'seat' ? (handleOf(ev.from.seatId) ?? '成员') : ev.from.kind === 'user' ? '用户' : '系统');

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

const HANDOFF_TYPE_LABEL: Record<string, string> = {
  assign: '派活',
  handoff: '交接',
  review_round_feedback: '退回修改',
  delivery_preflight_failed: '预检退回',
  work_resume: '恢复工作',
  review_resume: '恢复审查',
};

export function handoffLabelOf(ev: BoardEventMeta): string {
  const type = payloadRecord(ev.payload)?.type;
  return typeof type === 'string' && type in HANDOFF_TYPE_LABEL ? HANDOFF_TYPE_LABEL[type]! : '派活';
}

function walkCollabRun(events: BoardEvent[], handleOf: HandleOf) {
  const segments: string[] = [];
  const push = (s: string) => {
    if (segments[segments.length - 1] !== s) segments.push(s);
  };
  let blockers = 0;
  for (const ev of events) {
    if (ev.kind === 'review_request') {
      push(summarizeReviewEvent(ev, handleOf));
    } else if (ev.kind === 'review_verdict') {
      const v = readReviewVerdict(ev);
      const who = senderHandle(ev, handleOf);
      if (v.verdict === 'approve') push(`${who} 通过`);
      else if (v.verdict === 'changes_requested') {
        push(`${who} 退回`);
        blockers += v.blockerCount;
      } else push(`${who} 给出结论`);
    } else if (ev.kind === 'handoff') {
      const t = recipientHandles(ev, handleOf);
      const verb = handoffLabelOf(ev);
      push(t.length ? `${verb} → ${t.map((x) => `@${x}`).join('、')}` : verb);
    } else if (ev.kind === 'system') {
      const t = systemPayloadType(ev);
      if (t === 'command_request' || t === 'command_claim' || t === 'command_response') push('命令申请');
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
    return `${handles
      .slice(0, 3)
      .map((h) => `@${h}`)
      .join('、')}${handles.length > 3 ? ' 等' : ''} 协作 · ${events.length} 条动态`;
  }
  return [segments[segments.length - 1]!, ...(blockers > 0 ? [`累计 ${blockers} 条阻断`] : []), `共 ${events.length} 条动态`].join(' · ');
}

export function describeCollabChain(events: BoardEvent[], handleOf: HandleOf): string {
  const segs = walkCollabRun(events, handleOf).segments;
  return (segs.length > 4 ? [...segs.slice(0, 3), '…', segs[segs.length - 1]!] : segs).join(' → ');
}
