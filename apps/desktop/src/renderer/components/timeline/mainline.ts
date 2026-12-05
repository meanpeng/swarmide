import {
  EXPERIENCE_CATEGORY_LABEL,
  parseGatePayload,
  type AbsPath,
  type AgentMessagePayload,
  type BoardEvent,
  type ExperienceCategory,
  type ExperienceId,
  type ExperienceScope,
  type ExperienceSystemEventPayload,
  type SeatId,
  type TurnCheckpointMarker,
} from '@swarmide/shared';

const IMPORTANT_KERNEL_BODY = /额度受阻|停滞|失败|冲突|增援请求/;
const EXP_ACTIONS = new Set<ExperienceSystemEventPayload['action']>(['created', 'updated', 'expired']);
const EXP_SCOPES = new Set<ExperienceScope>(['shared', 'seat']);

const NON_MAINLINE_SYSTEM_TYPES = new Set([
  'auto_approval_summary',
  'review_arbitration',
  'review_check_result',
  'delivery_check_prepared',
  'delivery_check_failed',
]);

function systemPayloadType(ev: BoardEvent): string | null {
  if (ev.kind !== 'system' || !ev.payload || typeof ev.payload !== 'object') return null;
  const t = (ev.payload as { type?: unknown }).type;
  return typeof t === 'string' ? t : null;
}

export function isAutoApprovalSummary(ev: BoardEvent): boolean {
  return systemPayloadType(ev) === 'auto_approval_summary';
}

export function eventInvolvesSeat(ev: BoardEvent, seatId: SeatId): boolean {
  if ((ev.from.kind === 'seat' && ev.from.seatId === seatId) || ev.to.includes(seatId)) return true;
  if (parseExperienceRecordedEvent(ev)?.actorSeatId === seatId) return true;
  if (ev.payload && typeof ev.payload === 'object') {
    const p = ev.payload as Record<string, unknown>;
    if (
      p.checkerSeatId === seatId ||
      p.authorSeatId === seatId ||
      p.seatId === seatId ||
      p.actorSeatId === seatId
    ) return true;
  }
  return false;
}

export function isMainlineTimelineEvent(ev: BoardEvent, leadSeatId: SeatId): boolean {
  if (ev.kind === 'user_message' || ev.kind === 'gate' || ev.kind === 'approval' || parseGatePayload(ev.payload) !== null) return true;
  const sysType = systemPayloadType(ev);
  if (sysType && NON_MAINLINE_SYSTEM_TYPES.has(sysType)) return false;
  if (ev.kind === 'system') return true;
  if (ev.from.kind === 'kernel') return IMPORTANT_KERNEL_BODY.test(ev.body);
  if (ev.from.kind === 'seat' && ev.from.seatId === leadSeatId) {
    return ev.kind === 'agent_message' && !ev.to.some((id) => id !== leadSeatId);
  }
  return false;
}

export function parseExperienceRecordedEvent(ev: BoardEvent): ExperienceSystemEventPayload | null {
  if (ev.kind !== 'system' || !ev.payload || typeof ev.payload !== 'object') return null;
  const p = ev.payload as Record<string, unknown>;
  if (
    p.type !== 'experience_recorded' ||
    typeof p.action !== 'string' || !EXP_ACTIONS.has(p.action as ExperienceSystemEventPayload['action']) ||
    typeof p.entryId !== 'string' || !p.entryId ||
    typeof p.projectDir !== 'string' || !p.projectDir ||
    typeof p.scope !== 'string' || !EXP_SCOPES.has(p.scope as ExperienceScope) ||
    (p.seatHandle !== null && p.seatHandle !== undefined && typeof p.seatHandle !== 'string') ||
    typeof p.category !== 'string' || !Object.prototype.hasOwnProperty.call(EXPERIENCE_CATEGORY_LABEL, p.category) ||
    typeof p.title !== 'string' || typeof p.actorSeatId !== 'string' || typeof p.actorHandle !== 'string'
  ) return null;
  return {
    type: 'experience_recorded',
    action: p.action as ExperienceSystemEventPayload['action'],
    entryId: p.entryId as ExperienceId,
    projectDir: p.projectDir as AbsPath,
    scope: p.scope as ExperienceScope,
    seatHandle: typeof p.seatHandle === 'string' ? p.seatHandle : null,
    category: p.category as ExperienceCategory,
    title: p.title,
    ...(typeof p.undone === 'boolean' ? { undone: p.undone } : {}),
    ...(typeof p.undoneAt === 'number' ? { undoneAt: p.undoneAt } : {}),
    actorSeatId: p.actorSeatId as SeatId,
    actorHandle: p.actorHandle,
  };
}

export const isExperienceRecordedEvent = (ev: BoardEvent): boolean => parseExperienceRecordedEvent(ev) !== null;

export function readCheckpointMarker(payload: unknown): TurnCheckpointMarker | null {
  if (!payload || typeof payload !== 'object') return null;
  const marker = (payload as AgentMessagePayload).checkpoint;
  return marker?.before === true || marker?.after === true ? marker : null;
}

export function isEmptyAgentMessage(ev: BoardEvent): boolean {
  if (ev.kind !== 'agent_message' || ev.body?.trim() || readCheckpointMarker(ev.payload)) return false;
  const p = ev.payload as { steps?: unknown; toolCalls?: unknown } | null | undefined;
  return !(p && typeof p === 'object' && ((Array.isArray(p.steps) && p.steps.length > 0) || (Array.isArray(p.toolCalls) && p.toolCalls.length > 0)));
}

export type TimelineItem = { type: 'event'; ev: BoardEvent } | { type: 'collab'; key: number; events: BoardEvent[] };

export function groupTimelineItems(events: BoardEvent[], leadSeatId: SeatId): TimelineItem[] {
  const items: TimelineItem[] = [];
  for (const ev of events) {
    if (isMainlineTimelineEvent(ev, leadSeatId)) { items.push({ type: 'event', ev }); continue; }
    const last = items[items.length - 1];
    if (last?.type === 'collab') last.events.push(ev);
    else items.push({ type: 'collab', key: ev.seq, events: [ev] });
  }
  return items;
}

export interface ReviewRequestInfo { round: number | null; sha: string | null; diffStat: string; }
export interface ReviewVerdictInfo { round: number | null; verdict: 'approve' | 'changes_requested' | null; blockerCount: number; suggestionCount: number; }
export type HandleOf = (id: SeatId) => string | undefined;

export function readReviewRequest(ev: BoardEvent): ReviewRequestInfo {
  const p = (ev.payload ?? {}) as { round?: unknown; deliverySha?: unknown; diffStat?: unknown };
  const round = typeof p.round === 'number' ? p.round : (/第\s*(\d+)\s*轮/.exec(ev.body) ? Number(RegExp.$1) : null);
  return { round, sha: typeof p.deliverySha === 'string' && p.deliverySha ? p.deliverySha : null, diffStat: typeof p.diffStat === 'string' ? p.diffStat : '' };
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

export function handoffTitle(body: string): string {
  const first = body.replace(/^\s*\[派活\s*(?:->|→)\s*@[^\]]*\]\s*/, '').split(/\r?\n/).map((l) => l.replace(/^[#>*\-\s]+/, '').trim()).find(Boolean) ?? '';
  return first.length > 60 ? `${first.slice(0, 60)}…` : first;
}

export function handoffTargets(ev: BoardEvent, handleOf: HandleOf): string[] {
  const fromTo = recipientHandles(ev, handleOf);
  if (fromTo.length > 0) return fromTo;
  const m = /^\s*\[派活\s*(?:->|→)\s*@([^\]\s]+)/.exec(ev.body);
  return m ? [m[1]!] : [];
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
      const r = readReviewRequest(ev);
      push(`${senderHandle(ev, handleOf)} 提交${r.round ? `第 ${r.round} 轮` : ''}审查`);
    } else if (ev.kind === 'review_verdict') {
      const v = readReviewVerdict(ev);
      const who = senderHandle(ev, handleOf);
      if (v.verdict === 'approve') push(`${who} 通过`);
      else if (v.verdict === 'changes_requested') { push(`${who} 退回`); blockers += v.blockerCount; }
      else push(`${who} 给出结论`);
    } else if (ev.kind === 'handoff') {
      const t = handoffTargets(ev, handleOf);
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
  const head = segs.length > 4 ? [...segs.slice(0, 3), '…', segs[segs.length - 1]!] : segs;
  return head.join(' → ');
}
