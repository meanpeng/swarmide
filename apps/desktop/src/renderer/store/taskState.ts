import { DECISION_GATE_KINDS } from '@swarmide/shared';
import type {
  ApprovalRequest, BackendKind, BackendModelList, BoardEvent, BoardSeq, EngineSession, MentionCandidate, ModelRef,
  NormEvent, PendingDecisionGate, PermissionProfile, QueuedMessage, QueuedMessageId, QuotaSnapshot, Seat, SeatId,
  TalentCandidate, Task, TaskId, TaskSnapshot, WorktreeInfo,
} from '@swarmide/shared';
import type { QueuedMessageItem } from '../components/timeline/types';

export type PrimaryNav = 'task' | 'roles' | 'settings';
export type CenterTab = 'chat' | 'board' | 'diff' | 'files';
export type TimelineActivityMode = 'main' | 'all';
export const DEFAULT_TIMELINE_ACTIVITY_MODE: TimelineActivityMode = 'main';

export interface DraftTaskConfig { projectDir: string | null; model: ModelRef; permission: PermissionProfile; }
export interface CapturedDiffFile { path: string; unifiedDiff: string | null; additions: number | null; deletions: number | null; seatId: SeatId | null; updatedAt: number; }
export interface NoticeBanner { id: number; level: 'info' | 'warn' | 'error'; message: string; taskId: TaskId | null; count?: number; createdAt?: number; }
export interface FoldedSnapshotBundle { mergedSnap: TaskSnapshot; mergedEvents: BoardEvent[]; seatTouchedDuringFetch: boolean; mergedQueue: QueuedMessageItem[] | undefined; }

export const NOTICE_AUTO_DISMISS_MS: Record<NoticeBanner['level'], number> = { info: 4000, warn: 7000, error: 10000 };
export const DRAFT_PREFS_KEY = 'swarmide:draftPrefs:v1';
export const TIMELINE_ACTIVITY_MODE_KEY = 'swarmide:timelineActivityMode:v1';
export const EMPTY_MENTIONS: MentionCandidate[] = [];
export const EMPTY_QUEUED_MESSAGES: QueuedMessageItem[] = [];
export const DEFAULT_DRAFT_CONFIG: DraftTaskConfig = {
  projectDir: null,
  model: { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' },
  permission: 'auto_edit',
};
const VALID_PERMISSIONS = new Set<PermissionProfile>(['read_only', 'ask', 'auto_edit', 'full_access']);

export type BufferedEvent =
  | { eventSeq: number; kind: 'task/updated'; task: Task }
  | { eventSeq: number; kind: 'seat/updated'; seat: Seat }
  | { eventSeq: number; kind: 'session/updated'; session: EngineSession }
  | { eventSeq: number; kind: 'board/appended' | 'board/updated'; event: BoardEvent }
  | { eventSeq: number; kind: 'approval/updated'; approval: ApprovalRequest }
  | { eventSeq: number; kind: 'worktree/updated'; worktree: WorktreeInfo }
  | { eventSeq: number; kind: 'queue/updated'; taskId: TaskId; queue: QueuedMessage[] }
  | { eventSeq: number; kind: 'engine/event'; taskId: TaskId; seatId: SeatId; event: NormEvent };

export const filterVisibleNotices = (notices: NoticeBanner[], activeTaskId: TaskId | null): NoticeBanner[] =>
  notices.filter((n) => n.taskId === null || n.taskId === activeTaskId);

export function loadDraftConfig(): DraftTaskConfig {
  try {
    const raw = window.localStorage?.getItem(DRAFT_PREFS_KEY);
    if (!raw) return DEFAULT_DRAFT_CONFIG;
    const p = JSON.parse(raw) as Partial<DraftTaskConfig>;
    if (!p || typeof p !== 'object') return DEFAULT_DRAFT_CONFIG;
    return {
      projectDir: typeof p.projectDir === 'string' && p.projectDir.trim() ? p.projectDir : null,
      model: p.model && typeof p.model.backend === 'string' && typeof p.model.modelId === 'string' ? p.model : DEFAULT_DRAFT_CONFIG.model,
      permission: p.permission && VALID_PERMISSIONS.has(p.permission) ? p.permission : DEFAULT_DRAFT_CONFIG.permission,
    };
  } catch { return DEFAULT_DRAFT_CONFIG; }
}

export function saveDraftConfig(cfg: DraftTaskConfig): void {
  try { window.localStorage?.setItem(DRAFT_PREFS_KEY, JSON.stringify(cfg)); } catch { /* ignore */ }
}

export function loadTimelineActivityModes(): Record<string, TimelineActivityMode> {
  try {
    const raw = window.sessionStorage?.getItem(TIMELINE_ACTIVITY_MODE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, TimelineActivityMode> = {};
    for (const [k, v] of Object.entries(parsed)) if (v === 'main' || v === 'all') out[k] = v;
    return out;
  } catch { return {}; }
}

export function saveTimelineActivityModes(modes: Record<string, TimelineActivityMode>): void {
  try { window.sessionStorage?.setItem(TIMELINE_ACTIVITY_MODE_KEY, JSON.stringify(modes)); } catch { /* ignore */ }
}

export function countDiffStats(unifiedDiff: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of unifiedDiff.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) continue;
    if (line.startsWith('+')) additions++;
    else if (line.startsWith('-')) deletions++;
  }
  return { additions, deletions };
}

export function mergeBoardEvents(base: BoardEvent[], extra: BoardEvent[]): BoardEvent[] {
  const bySeq = new Map<number, BoardEvent>();
  for (const ev of base) bySeq.set(ev.seq, ev);
  for (const ev of extra) bySeq.set(ev.seq, ev);
  return Array.from(bySeq.values()).sort((a, b) => a.seq - b.seq);
}

export function applyBoardEventToSnapshot(snapshot: TaskSnapshot, event: BoardEvent): TaskSnapshot {
  const headSeq = snapshot.headSeq === null || event.seq > snapshot.headSeq ? event.seq : snapshot.headSeq;
  const payload = event.payload as { type?: string; status?: string; decisionOwner?: 'lead' } | null;
  let nextPendingDecisionGates = snapshot.pendingDecisionGates;
  let nextPendingTalentGates = snapshot.pendingTalentGates;

  if (event.kind === 'gate' && payload?.type) {
    if (snapshot.pendingDecisionGates && DECISION_GATE_KINDS.includes(payload.type as PendingDecisionGate['kind'])) {
      const gates = snapshot.pendingDecisionGates.filter((g) => g.seq !== event.seq);
      if (payload.status === 'pending' && payload.decisionOwner !== 'lead') {
        gates.push({ seq: event.seq, kind: payload.type as PendingDecisionGate['kind'], title: event.body, createdAt: event.createdAt, event });
        gates.sort((a, b) => a.seq - b.seq);
      }
      nextPendingDecisionGates = gates;
    }
    if (snapshot.pendingTalentGates && (payload.type === 'field_record_batch' || payload.type === 'profile_update_proposal')) {
      const talentGates = snapshot.pendingTalentGates.filter((g) => g.seq !== event.seq);
      if (payload.status === 'pending') {
        talentGates.push(event);
        talentGates.sort((a, b) => a.seq - b.seq);
      }
      nextPendingTalentGates = talentGates;
    }
  }

  if (
    headSeq === snapshot.headSeq &&
    nextPendingDecisionGates === snapshot.pendingDecisionGates &&
    nextPendingTalentGates === snapshot.pendingTalentGates
  ) {
    return snapshot;
  }
  return {
    ...snapshot,
    headSeq,
    ...(nextPendingDecisionGates !== snapshot.pendingDecisionGates ? { pendingDecisionGates: nextPendingDecisionGates } : {}),
    ...(nextPendingTalentGates !== snapshot.pendingTalentGates ? { pendingTalentGates: nextPendingTalentGates } : {}),
  };
}

function upsertByKey<T>(list: T[], incoming: T, match: (item: T) => boolean): T[] {
  const idx = list.findIndex(match);
  if (idx < 0) return [...list, incoming];
  const next = list.slice();
  next[idx] = incoming;
  return next;
}

export const upsertSeat = (seats: Seat[], incoming: Seat): Seat[] => upsertByKey(seats, incoming, (s) => s.id === incoming.id);
export const upsertSession = (sessions: EngineSession[], incoming: EngineSession): EngineSession[] => upsertByKey(sessions, incoming, (s) => s.id === incoming.id);
export const upsertWorktree = (list: WorktreeInfo[], incoming: WorktreeInfo): WorktreeInfo[] => upsertByKey(list, incoming, (w) => w.seatId === incoming.seatId);
export const upsertQuotaSnapshot = (prev: QuotaSnapshot[], incoming: QuotaSnapshot): QuotaSnapshot[] => {
  const cleaned = incoming.backend === 'antigravity'
    ? prev
    : prev.filter((q) => q.backend !== incoming.backend || (incoming.group === null ? q.group === null : q.group !== null));
  return upsertByKey(cleaned, incoming, (q) => q.backend === incoming.backend && q.group === incoming.group);
};

export function applyApprovalToPending(list: ApprovalRequest[], incoming: ApprovalRequest): ApprovalRequest[] {
  const remaining = list.filter((a) => a.id !== incoming.id);
  return incoming.state === 'pending' ? [...remaining, incoming] : remaining;
}

const toMentionCandidate = (s: Seat): MentionCandidate => ({
  taskId: s.taskId, seatId: s.id, handle: s.handle, backend: s.model.backend,
  modelId: s.model.modelId, effort: s.model.effort, runtime: s.runtime,
});

export const deriveCandidatesFromSeats = (taskId: TaskId, seats: Seat[]): MentionCandidate[] =>
  seats.filter((s) => s.taskId === taskId && s.role === 'member' && s.lifecycle === 'active').map(toMentionCandidate);

export function applySeatUpdateToCandidates(prev: MentionCandidate[], seat: Seat): MentionCandidate[] {
  const without = prev.filter((c) => c.seatId !== seat.id);
  return seat.role === 'member' && seat.lifecycle === 'active' ? [...without, toMentionCandidate(seat)] : without;
}

export function applyCapturedDiffEvent(
  prev: Record<string, CapturedDiffFile[]>, taskId: TaskId, seatId: SeatId, event: Extract<NormEvent, { type: 'diff' }>,
): Record<string, CapturedDiffFile[]> {
  const list = prev[taskId] ?? [];
  const existing = list.find((f) => f.path === event.path) ?? null;
  let nextFile: CapturedDiffFile;
  if (event.unifiedDiff === null) {
    nextFile = existing && existing.unifiedDiff !== null
      ? { ...existing, seatId, updatedAt: event.at }
      : { path: event.path, unifiedDiff: null, additions: null, deletions: null, seatId, updatedAt: event.at };
  } else {
    const { additions, deletions } = countDiffStats(event.unifiedDiff);
    nextFile = { path: event.path, unifiedDiff: event.unifiedDiff, additions, deletions, seatId, updatedAt: event.at };
  }
  return { ...prev, [taskId]: upsertByKey(list, nextFile, (f) => f.path === event.path) };
}

export function foldBufferedSnapshotEvents(
  taskId: TaskId, extendedSnap: TaskSnapshot, eventsRes: BoardEvent[], postSnapBuffer: BufferedEvent[],
): FoldedSnapshotBundle {
  let mergedSnap: TaskSnapshot = {
    ...extendedSnap, seats: [...extendedSnap.seats], sessions: [...extendedSnap.sessions],
    pendingApprovals: [...extendedSnap.pendingApprovals], worktrees: [...extendedSnap.worktrees],
    ...(extendedSnap.pendingTalentGates ? { pendingTalentGates: [...extendedSnap.pendingTalentGates] } : {}),
  };
  let mergedEvents = [...eventsRes];
  let seatTouchedDuringFetch = false;
  let mergedQueue: QueuedMessageItem[] | undefined = Array.isArray(extendedSnap.queue) ? [...extendedSnap.queue] : undefined;

  for (const item of postSnapBuffer) {
    if (item.kind === 'task/updated' && item.task.id === taskId) mergedSnap = { ...mergedSnap, task: item.task };
    else if (item.kind === 'seat/updated' && item.seat.taskId === taskId) { mergedSnap = { ...mergedSnap, seats: upsertSeat(mergedSnap.seats, item.seat) }; seatTouchedDuringFetch = true; }
    else if (item.kind === 'session/updated' && item.session.taskId === taskId) mergedSnap = { ...mergedSnap, sessions: upsertSession(mergedSnap.sessions, item.session) };
    else if ((item.kind === 'board/appended' || item.kind === 'board/updated') && item.event.taskId === taskId) {
      mergedEvents = mergeBoardEvents(mergedEvents, [item.event]);
      mergedSnap = applyBoardEventToSnapshot(mergedSnap, item.event);
    } else if (item.kind === 'approval/updated' && item.approval.taskId === taskId) mergedSnap = { ...mergedSnap, pendingApprovals: applyApprovalToPending(mergedSnap.pendingApprovals, item.approval) };
    else if (item.kind === 'worktree/updated' && item.worktree.taskId === taskId) mergedSnap = { ...mergedSnap, worktrees: upsertWorktree(mergedSnap.worktrees, item.worktree) };
    else if (item.kind === 'queue/updated' && item.taskId === taskId) mergedQueue = item.queue;
  }
  return { mergedSnap, mergedEvents, seatTouchedDuringFetch, mergedQueue };
}

export function seedModelListsFromTalent(talentList: TalentCandidate[]): BackendModelList[] {
  const byBackend = new Map<BackendKind, BackendModelList['models']>();
  for (const t of talentList) {
    const list = byBackend.get(t.model.backend) ?? [];
    if (!list.some((m) => m.modelId === t.model.modelId)) {
      list.push({ modelId: t.model.modelId, label: t.name, efforts: ['low', 'medium', 'high'], isDefault: list.length === 0 });
    }
    byBackend.set(t.model.backend, list);
  }
  const now = Date.now();
  return (['claude-code', 'codex', 'antigravity'] as const)
    .filter((b) => (byBackend.get(b)?.length ?? 0) > 0)
    .map((b) => ({ backend: b, models: byBackend.get(b)!, fetchedAt: now, error: null }));
}

export const upsertQueuedMessageInMap = (prev: Record<string, QueuedMessageItem[]>, taskId: TaskId, item: QueuedMessageItem) =>
  ({ ...prev, [taskId]: upsertByKey(prev[taskId] ?? [], item, (m) => m.id === item.id) });

export function removeQueuedMessageFromMap(prev: Record<string, QueuedMessageItem[]>, taskId: TaskId, queueId: QueuedMessageId): Record<string, QueuedMessageItem[]> {
  const list = prev[taskId];
  if (!list) return prev;
  const nextList = list.filter((m) => m.id !== queueId);
  if (nextList.length === 0) { const next = { ...prev }; delete next[taskId]; return next; }
  return { ...prev, [taskId]: nextList };
}

export function getActiveSeat(snapshot: TaskSnapshot | null, focusSeatId: SeatId | null): Seat | null {
  if (!snapshot) return null;
  if (focusSeatId) { const f = snapshot.seats.find((s) => s.id === focusSeatId); if (f) return f; }
  return snapshot.seats.find((s) => s.id === snapshot.task.leadSeatId) ?? snapshot.seats[0] ?? null;
}

export function isContextResetEvent(ev: BoardEvent): boolean {
  if (ev.kind !== 'system') return false;
  const p = ev.payload as { type?: unknown } | null | undefined;
  return Boolean(p && typeof p === 'object' && p.type === 'context_reset');
}

function isSessionInvalidatedByReset(snapshot: TaskSnapshot, candidate: EngineSession, seatId: SeatId, boardEvents?: readonly BoardEvent[]): boolean {
  if (!boardEvents?.length) return false;
  const taskId = snapshot.task?.id;
  for (const ev of boardEvents) {
    if (!isContextResetEvent(ev) || (taskId && ev.taskId && ev.taskId !== taskId)) continue;
    const p = ev.payload as { type: 'context_reset'; seatId?: unknown; previousSessionId?: unknown };
    if (p.seatId === seatId && ((typeof p.previousSessionId === 'string' && p.previousSessionId === candidate.id) || ev.createdAt >= candidate.createdAt)) return true;
  }
  return false;
}

function newestHistoricalSession(snapshot: TaskSnapshot, seatId: SeatId): EngineSession | null {
  const own = snapshot.sessions.filter((s) => s.seatId === seatId).sort((a, b) => b.createdAt - a.createdAt);
  return own.find((s) => s.nativeId) ?? own[0] ?? null;
}

export function findSeatsNeedingResetBackfill(snapshot: TaskSnapshot, loadedEvents: readonly BoardEvent[]): { seatIds: Set<SeatId>; minCreatedAt: number; oldestSeq: BoardSeq } | null {
  if (loadedEvents.length === 0) return null;
  let earliest = loadedEvents[0]!;
  for (let i = 1; i < loadedEvents.length; i++) if (loadedEvents[i]!.seq < earliest.seq) earliest = loadedEvents[i]!;
  if (earliest.seq <= 1) return null;

  const seatIds = new Set<SeatId>();
  let minCreatedAt = Number.POSITIVE_INFINITY;
  for (const seat of snapshot.seats) {
    if (seat.currentSessionId) continue;
    const candidate = newestHistoricalSession(snapshot, seat.id);
    if (!candidate || isSessionInvalidatedByReset(snapshot, candidate, seat.id, loadedEvents)) continue;
    if (earliest.createdAt >= candidate.createdAt) {
      seatIds.add(seat.id);
      if (candidate.createdAt < minCreatedAt) minCreatedAt = candidate.createdAt;
    }
  }
  return seatIds.size > 0 ? { seatIds, minCreatedAt, oldestSeq: earliest.seq } : null;
}

export function getSeatSession(snapshot: TaskSnapshot | null, seat: Seat | null, boardEvents?: readonly BoardEvent[]): EngineSession | null {
  if (!snapshot || !seat) return null;
  if (seat.currentSessionId) {
    const found = snapshot.sessions.find((s) => s.id === seat.currentSessionId);
    if (found) return found;
  }
  const candidate = newestHistoricalSession(snapshot, seat.id);
  return !candidate || isSessionInvalidatedByReset(snapshot, candidate, seat.id, boardEvents) ? null : candidate;
}

export const taskTodoCount = (t: { pendingApprovals: number; pendingDecisionGates?: number }): number =>
  t.pendingApprovals + (t.pendingDecisionGates ?? 0);
