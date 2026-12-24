import type { PendingDecisionGate } from './gates';
/** Compact MCP payload projections for board_read, pending_decisions, resolve_decision, check_resources and mailbox notices. */
import {
  subscriptionTierKey,
  type AskUserQuestion,
  type Assignment,
  type BackendKind,
  type BackendModelList,
  type BoardRecord,
  type BoardSeq,
  type EngineSession,
  type PermissionProfile,
  type QuotaSnapshot,
  type ReviewBlocker,
  type ReviewVerdict,
  type Seat,
} from '@swarmide/shared';
import { BACKEND_CAPABILITIES_BY_PERMISSION } from '../adapters/types';
import { costTierOf, defaultEffortFor } from '../util/model-cost';
import { withoutPlacement } from '../util/placement';
import { blockerShortId } from './blocker-targets';

const NOISE_SYSTEM_TYPES = new Set(['experience_recalled', 'delivery_verification_started', 'auto_approval_summary']);

const isBoardNoiseEvent = (event: BoardRecord): boolean =>
  event.kind === 'system' && NOISE_SYSTEM_TYPES.has(String((event.payload as { type?: unknown } | null)?.type ?? ''));

const isEmptyMessage = (event: BoardRecord): boolean =>
  event.kind === 'agent_message' && !event.body.trim() && (event.payload as { type?: unknown } | null)?.type !== 'report_done';

export function clipText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(1, maxChars - 1))}…`;
}

function compactFrom(event: BoardRecord): Record<string, unknown> {
  if (event.from.kind === 'seat') {
    return event.fromSnapshot
      ? { kind: 'seat', handle: event.fromSnapshot.handle, modelId: event.fromSnapshot.modelId }
      : { kind: 'seat', seatId: event.from.seatId };
  }
  return { kind: event.from.kind };
}

/** Apply seat-level visibility rules to a board event (returns null when hidden from caller). */
export function filterBoardEventForSeat(
  event: BoardRecord,
  callerSeat: Seat,
  skipNoise: boolean,
  skipEmptyMessages = false,
): BoardRecord | null {
  if ((skipNoise && isBoardNoiseEvent(event)) || (skipEmptyMessages && isEmptyMessage(event))) return null;
  if (event.kind !== 'system' || !event.payload || typeof event.payload !== 'object') return event;
  const p = event.payload as Record<string, unknown>;
  if (typeof p.type === 'string' && p.type.startsWith('command_'))
    return callerSeat.role === 'lead' || p.seatId === callerSeat.id ? event : null; // command text/output: lead + requester only
  if (p.type === 'experience_recorded') {
    if (callerSeat.role !== 'lead' && p.scope === 'seat' && (callerSeat.memberId == null || p.memberId !== callerSeat.memberId))
      return null;
    return event;
  }
  if (p.type === 'experience_recalled') {
    if (callerSeat.role === 'lead') return event;
    const isTargetSeat = typeof p.seatId === 'string' && p.seatId === callerSeat.id;
    const rawEntries = Array.isArray(p.entries) ? p.entries : [];
    const visible = rawEntries.filter(
      (item) => Boolean(item && typeof item === 'object') && ((item as { scope?: unknown }).scope === 'shared' || isTargetSeat),
    );
    if (!visible.length) return null;
    if (visible.length === rawEntries.length) return event;
    const titles = visible.map((item) => `「${String((item as { title?: unknown }).title ?? '')}」`).join('、');
    return {
      ...event,
      body: `已为 @${typeof p.seatHandle === 'string' ? p.seatHandle : ''} 主动召回 ${visible.length} 条工作区经验：${titles}`,
      payload: { ...p, entries: visible },
    };
  }
  return event;
}

/** Project a BoardRecord for `board_read`: strips outer wrappers and body/payload duplication. */
export function compactBoardEvent(event: BoardRecord, includeSteps: boolean): Record<string, unknown> {
  const base: Record<string, unknown> = {
    seq: event.seq,
    kind: event.kind,
    from: compactFrom(event),
    ...(event.to.length ? { to: event.to } : {}),
    ...(event.refs.length ? { refs: event.refs } : {}),
    createdAt: event.createdAt,
  };
  const p = event.payload && typeof event.payload === 'object' ? (event.payload as Record<string, unknown>) : null;
  const firstLine = () => event.body.split('\n')[0] ?? event.body;

  if (event.kind === 'agent_message') {
    if (p?.type === 'report_done') {
      return {
        ...base,
        body: event.body,
        payload: {
          type: 'report_done',
          ...(typeof p.assignmentId === 'string' ? { assignmentId: p.assignmentId } : {}),
          ...(p.committedSha !== undefined ? { committedSha: p.committedSha } : {}),
          ...(includeSteps && Array.isArray(p.steps) ? { steps: p.steps } : {}),
        },
      };
    }
    return includeSteps && p ? { ...base, body: event.body, payload: p } : { ...base, body: event.body };
  }

  if (event.kind === 'review_request' && p) {
    const compactPayload: Record<string, unknown> = {
      ...(p.assignmentId !== undefined ? { assignmentId: p.assignmentId } : {}),
      ...(p.round !== undefined ? { round: p.round } : {}),
      ...(p.deliverySha !== undefined ? { deliverySha: p.deliverySha } : {}),
      ...(p.previousDeliverySha ? { previousDeliverySha: p.previousDeliverySha } : {}),
      ...(p.baseSha !== undefined ? { baseSha: p.baseSha } : {}),
      ...(p.changedPaths !== undefined ? { changedPaths: p.changedPaths } : {}),
      ...(typeof p.diffStat === 'string' && p.diffStat ? { diffStat: p.diffStat } : {}),
      ...(Array.isArray(p.preflight) ? { preflight: p.preflight } : {}),
      ...(Array.isArray(p.checkerHandles) ? { checkers: p.checkerHandles } : {}),
    };
    const body = event.body;
    return { ...base, body, payload: compactPayload };
  }

  if (event.kind === 'review_verdict' && p) {
    const v = p as Partial<ReviewVerdict>;
    return {
      ...base,
      body: firstLine(),
      payload: {
        assignmentId: v.assignmentId,
        round: v.round,
        reviewedSha: v.reviewedSha,
        verdict: v.verdict,
        blockers: (v.blockers ?? []).map((b) => ({ id: blockerShortId(b), ...b })),
        suggestions: v.suggestions ?? [],
      },
    };
  }

  if (event.kind === 'handoff' && p?.type === 'review_round_feedback') {
    const bs = Array.isArray(p.blockers) ? (p.blockers as ReviewBlocker[]) : [];
    return {
      ...base,
      body: firstLine(),
      payload: {
        type: 'review_round_feedback',
        assignmentId: p.assignmentId,
        round: p.round,
        deliverySha: p.deliverySha,
        blockers: bs.map((b) => ({ id: blockerShortId(b), ...b })),
        suggestions: p.suggestions ?? [],
      },
    };
  }

  if (event.kind === 'handoff' && p?.type === 'delivery_preflight_failed') {
    return {
      ...base,
      body: firstLine(),
      payload: { type: p.type, assignmentId: p.assignmentId, deliverySha: p.deliverySha, reason: p.reason, preflight: p.preflight },
    };
  }

  if (event.kind === 'gate' && p?.type === 'dispute') {
    const { item: _item, reason: _reason, ...rest } = withoutPlacement(p);
    return { ...base, body: event.body, payload: rest };
  }

  if (event.kind === 'system' && p?.type === 'integration_check_result') {
    const results = Array.isArray(p.results)
      ? (p.results as Array<Record<string, unknown>>).map(({ output, ...r }) =>
          r.status === 'passed' ? r : { ...r, ...(output ? { output } : {}) },
        )
      : p.results;
    return {
      ...base,
      body: firstLine(),
      payload: { type: p.type, targetHead: p.targetHead, candidateSha: p.candidateSha, scripts: p.scripts, results },
    };
  }

  return p ? { ...base, body: event.body, payload: withoutPlacement(p) } : { ...base, body: event.body };
}

export interface CompactPendingDecision {
  seq: BoardSeq;
  kind: PendingDecisionGate['kind'];
  title: string;
  assignmentId?: string;
  round?: number;
  authorHandle?: string;
  checkerHandle?: string;
  blockers?: Array<{ index: number; id: string; file: string; line: number | null; why: string; repro: string }>;
  questions?: Array<{ question: string; options?: string[]; multiSelect?: boolean }>;
  options?: string[];
  multiSelect?: boolean;
  seatHandle?: string;
  backend?: string;
  modelId?: string;
  resetsAt?: string | null;
  rationale?: string;
  rows?: Array<{ handle: string; access: string; model: unknown }>;
}

/** Compact representation of lead-owned pending decision gates without duplicating body/payload/event wrappers. */
export function compactPendingDecisions(gates: PendingDecisionGate[]): CompactPendingDecision[] {
  return gates.map((g) => {
    const p = (g.event.payload ?? {}) as Record<string, unknown>;
    const out: CompactPendingDecision = { seq: g.seq, kind: g.kind, title: g.title };
    if (g.kind === 'review_escalation') {
      if (typeof p.assignmentId === 'string') out.assignmentId = p.assignmentId;
      if (typeof p.round === 'number') out.round = p.round;
      if (typeof p.authorHandle === 'string') out.authorHandle = p.authorHandle;
      if (typeof p.checkerHandle === 'string') out.checkerHandle = p.checkerHandle;
      const blockers = Array.isArray(p.blockers) ? (p.blockers as ReviewBlocker[]) : [];
      if (blockers.length) {
        out.blockers = blockers.map((b, index) => ({
          index,
          id: blockerShortId(b),
          file: b.file,
          line: b.line,
          why: b.why,
          repro: clipText(b.repro, 200),
        }));
      }
    } else if (g.kind === 'ask_user') {
      if (typeof p.askerHandle === 'string') out.seatHandle = p.askerHandle;
      const qs = (p.questions as AskUserQuestion[] | undefined) ?? [];
      if (qs.length > 1) {
        out.questions = qs.map((q) => ({
          question: q.question,
          ...(q.options.length ? { options: q.options } : {}),
          ...(q.multiSelect ? { multiSelect: true } : {}),
        }));
      } else if (qs.length === 1) {
        if (qs[0]!.options.length) out.options = qs[0]!.options;
        if (qs[0]!.multiSelect) out.multiSelect = true;
      }
    } else if (g.kind === 'quota_blocked') {
      if (typeof p.seatHandle === 'string') out.seatHandle = p.seatHandle;
      if (typeof p.backend === 'string') out.backend = p.backend;
      if (typeof p.modelId === 'string') out.modelId = p.modelId;
      out.resetsAt = typeof p.resetsAt === 'number' ? new Date(p.resetsAt).toISOString() : null;
    } else if (g.kind === 'staffing_proposal') {
      if (typeof p.rationale === 'string' && p.rationale) out.rationale = p.rationale;
      if (Array.isArray(p.rows)) {
        out.rows = (p.rows as Array<{ handle: string; access: string; model: unknown }>).map((r) => ({
          handle: r.handle,
          access: r.access,
          model: r.model,
        }));
      }
    }
    return out;
  });
}

export function compactStaffingSeat(seat: Seat): Record<string, unknown> {
  return {
    id: seat.id,
    handle: seat.handle,
    roleCategory: seat.roleCategory,
    access: seat.access,
    permission: seat.permission,
    lifecycle: seat.lifecycle,
    model: seat.model,
    ...(seat.ephemeral ? { ephemeral: true } : {}),
    ...(seat.statusReason ? { statusReason: seat.statusReason } : {}),
  };
}

export function compactResolveDecisionResult(gateType: string, gateSeq: BoardSeq, decision: string, raw: unknown): Record<string, unknown> {
  const r = (raw ?? {}) as Record<string, unknown>;
  if (gateType === 'review_escalation') {
    const asg = r.assignment as Assignment | undefined;
    return {
      gateSeq,
      decision,
      receiptSeq: r.receiptSeq,
      ...(asg ? { assignmentId: asg.id, state: asg.state } : {}),
    };
  }
  if (gateType === 'ask_user') {
    return { gateSeq, decision, receiptSeq: r.receiptSeq };
  }
  if (gateType === 'staffing_proposal') {
    const seats = Array.isArray(r.seats) ? (r.seats as Array<{ handle: string }>).map((s) => s.handle) : [];
    return { gateSeq, decision, seats };
  }
  return { gateSeq, decision, ...(r.receiptSeq !== undefined ? { receiptSeq: r.receiptSeq } : {}) };
}

export function formatInlineBlockers(
  blockers: ReadonlyArray<{ index?: number; id?: string; file: string; line: number | null; why: string; repro: string }>,
  maxTotalChars = 900,
): string {
  const lines: string[] = [];
  let used = 0;
  for (let i = 0; i < blockers.length; i++) {
    const b = blockers[i]!;
    const idx = typeof b.index === 'number' ? b.index : i;
    const id = typeof b.id === 'string' && b.id ? b.id : blockerShortId(b);
    const loc = b.line !== null ? `${b.file}:${b.line}` : b.file;
    const entry = `- [${idx} | id=${id}] ${loc} | ${clipText(b.why, 180)} | 复现: ${clipText(b.repro, 140)}`;
    if (used + entry.length + 1 > maxTotalChars) {
      lines.push(`…（其余 ${blockers.length - i} 条阻断略）`);
      break;
    }
    lines.push(entry);
    used += entry.length + 1;
  }
  return lines.join('\n');
}

export function formatInlineQuestions(
  payload: Record<string, unknown>,
  gateSeq: number,
  maxTotalChars = 900,
): { text: string; truncated: boolean } {
  const qs = (payload.questions as AskUserQuestion[] | undefined) ?? [];
  if (qs.length === 0) return { text: '', truncated: false };
  if (qs.length === 1) {
    const q = qs[0]!;
    if (!q.options.length) return { text: '', truncated: false };
    const full = `候选项${q.multiSelect ? '（多选）' : ''}：${q.options.join('、')}`;
    if (full.length <= maxTotalChars) return { text: full, truncated: false };
    return { text: `${clipText(full, Math.max(80, maxTotalChars - 42))}（完整选项见 #${gateSeq} 或 pending_decisions）`, truncated: true };
  }
  const suffix = (rem: number) => `…（其余 ${rem} 题略；请用 board_read 读取 #${gateSeq} 或调 pending_decisions 查看完整选项）`;
  const lines: string[] = [];
  let used = 0;
  let truncated = false;
  for (let i = 0; i < qs.length; i++) {
    const q = qs[i]!;
    const opts = q.options.length ? `（${q.multiSelect ? '多选：' : '选项：'}${q.options.join('、')}）` : '';
    let line = `${i + 1}. ${q.question}${opts}`;
    const reserve = i < qs.length - 1 ? suffix(qs.length - i - 1).length + 1 : 0;
    const budget = maxTotalChars - used - (lines.length ? 1 : 0);
    if (line.length > budget) {
      if (lines.length === 0) {
        const cap = Math.max(80, maxTotalChars - suffix(qs.length - 1).length - 1);
        line = clipText(line, cap);
        lines.push(line);
        if (qs.length > 1) lines.push(suffix(qs.length - 1));
        truncated = true;
        break;
      }
      lines.push(suffix(qs.length - i));
      truncated = true;
      break;
    }
    if (reserve > 0 && line.length + reserve > budget && lines.length > 0) {
      lines.push(suffix(qs.length - i));
      truncated = true;
      break;
    }
    lines.push(line);
    used += line.length + (lines.length > 1 ? 1 : 0);
  }
  return { text: lines.join('\n'), truncated };
}

function compactOwnedPaths(paths: readonly string[]): { ownedPaths?: string[]; ownedPathsCount?: number } {
  return paths.length ? { ownedPaths: paths.slice(0, 3), ...(paths.length > 3 ? { ownedPathsCount: paths.length } : {}) } : {};
}

function compactQuotaPool(q: QuotaSnapshot, tier: string | null, exhausted: boolean) {
  return {
    group: q.group,
    plan: q.plan,
    ...(q.current ? { current: true } : {}),
    tier,
    exhausted,
    windows: q.windows.map((w) => ({
      name: w.name,
      remainingPct: w.usedFraction === null ? null : Math.max(0, Math.min(100, Math.round((1 - w.usedFraction) * 100))),
      status: w.status,
      ...(w.resetsAt ? { resetsAt: new Date(w.resetsAt).toISOString() } : {}),
    })),
  };
}

export function compactCheckResourcesBackend(params: {
  backend: BackendKind;
  quotas: readonly QuotaSnapshot[];
  tiers: Readonly<Record<string, string | null | undefined>>;
  recentlyQuotaBlocked: boolean;
  models: BackendModelList['models'];
}) {
  const { backend, quotas, tiers, recentlyQuotaBlocked, models } = params;
  const isAvail = (q: QuotaSnapshot) => q.windows.length === 0 || q.windows.every((w) => w.status !== 'exhausted');
  const availablePoolCount = quotas.filter(isAvail).length;
  const available =
    quotas.length === 0 ? null : backend === 'codex' && quotas.length > 1 ? availablePoolCount > 0 : availablePoolCount === quotas.length;
  return {
    backend,
    available,
    poolCount: quotas.length,
    availablePoolCount,
    recentlyQuotaBlocked,
    capabilitiesByPermission: BACKEND_CAPABILITIES_BY_PERMISSION[backend],
    pools: quotas.map((q) => compactQuotaPool(q, tiers[subscriptionTierKey(backend, q.group)] ?? null, !isAvail(q))),
    models: models.map(({ modelId, label, efforts, isDefault }) => {
      const def = defaultEffortFor(efforts);
      const redundantLabel = backend === 'codex' && modelId.includes('/') && label === modelId;
      return {
        modelId,
        ...(redundantLabel ? {} : { label }),
        efforts,
        ...(def ? { defaultEffort: def } : {}),
        costTier: costTierOf(backend, modelId),
        ...(isDefault ? { isDefault: true } : {}),
      };
    }),
  };
}

export function compactCheckResourcesSeat(params: {
  seat: Seat;
  context: EngineSession['context'] | null;
  participatedInTask: boolean;
  includeRoster: boolean;
  effectivePermission?: PermissionProfile;
  checks?: string[];
  busyReason?: string | null;
  visibleExperiences?: number;
}) {
  const { seat: s, context: c, participatedInTask, includeRoster, checks, busyReason = null, visibleExperiences } = params;
  const contextUsedPct =
    c && c.usedTokens !== null && c.windowTokens && c.windowTokens > 0 ? Math.round((c.usedTokens / c.windowTokens) * 100) : null;
  const base = { handle: s.handle, role: s.role, access: s.access, runtime: s.runtime, model: s.model, contextUsedPct, participatedInTask };
  if (!includeRoster) return base;
  return {
    ...base,
    seatId: s.id,
    roleCategory: s.roleCategory,
    ephemeral: Boolean(s.ephemeral),
    responsibility: s.charter.responsibility.slice(0, 120),
    ...compactOwnedPaths(s.charter.ownedPaths),
    effectivePermission: params.effectivePermission,
    busyReason,
    ...(checks?.length ? { checks } : {}),
    ...(visibleExperiences ? { visibleExperiences } : {}),
  };
}

export function compactCheckResourcesWorkspaceMember(params: {
  member: {
    handle: string;
    roleCategory: Seat['roleCategory'];
    access: Seat['access'];
    model: Seat['model'];
    charter: Seat['charter'];
    permission: PermissionProfile;
    checksHandles: string[];
  };
  visibleExperiences: number;
}) {
  const { member: m, visibleExperiences } = params;
  const effectivePermission: PermissionProfile =
    m.access === 'read' ? 'read_only' : m.permission === 'full_access' ? 'auto_edit' : m.permission;
  return {
    handle: m.handle,
    roleCategory: m.roleCategory,
    access: m.access,
    model: m.model,
    effectivePermission,
    responsibility: m.charter.responsibility.slice(0, 120),
    ...compactOwnedPaths(m.charter.ownedPaths),
    ...(m.checksHandles.length ? { checks: m.checksHandles } : {}),
    ...(visibleExperiences ? { visibleExperiences } : {}),
  };
}

export function paginateVisibleBoardEvents(params: {
  callerSeat: Seat;
  limit: number;
  skipNoise: boolean;
  skipEmptyMessages?: boolean;
  since?: number;
  seatId?: Seat['id'];
  fetchAfter: (afterSeq: number, batchSize: number) => BoardRecord[];
  fetchPage: (beforeSeq: BoardSeq | undefined, batchSize: number) => BoardRecord[];
}): { events: BoardRecord[]; nextSince?: BoardSeq } {
  const { callerSeat, limit, skipNoise, skipEmptyMessages = false, since, seatId, fetchAfter, fetchPage } = params;
  const matchesSeat = (e: BoardRecord) => !seatId || (e.from.kind === 'seat' && e.from.seatId === seatId);
  const batchSize = Math.max(limit, 50);
  if (since !== undefined) {
    const events: BoardRecord[] = [];
    let cursor = since;
    while (events.length < limit) {
      const batch = fetchAfter(cursor, batchSize);
      if (!batch.length) break;
      for (const e of batch) {
        cursor = e.seq;
        if (!matchesSeat(e)) continue;
        const vis = filterBoardEventForSeat(e, callerSeat, skipNoise, skipEmptyMessages);
        if (vis) {
          events.push(vis);
          if (events.length >= limit) break;
        }
      }
      if (batch.length < batchSize) break;
    }
    return { events, ...(cursor > since ? { nextSince: cursor as BoardSeq } : {}) };
  }
  let events: BoardRecord[] = [],
    beforeSeq: BoardSeq | undefined;
  while (events.length < limit) {
    const batch = fetchPage(beforeSeq, batchSize);
    if (!batch.length) break;
    const visible: BoardRecord[] = [];
    for (const e of batch) {
      const vis = matchesSeat(e) ? filterBoardEventForSeat(e, callerSeat, skipNoise, skipEmptyMessages) : null;
      if (vis) visible.push(vis);
    }
    events = [...visible, ...events];
    beforeSeq = batch[0]!.seq;
    if (batch.length < batchSize) break;
  }
  return { events: events.length > limit ? events.slice(-limit) : events };
}
