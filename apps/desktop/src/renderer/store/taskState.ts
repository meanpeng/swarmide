import type { AttentionItem } from '@swarmide/shared/v5';
import type {
  ApprovalRequest, BackendKind, BackendModelList, BoardEvent, EngineEvent, EngineSession,
  MentionCandidate, ModelRef, NormEvent, PermissionProfile, QueuedMessage, QueuedMessageId,
  QuotaSnapshot, ResumableSessionHint, Seat, SeatId, SeatPlanView, SeatSessionHint, TalentCandidate, Task,
  TaskId, TaskSnapshot, TaskSummary, TurnItemEvent, WorktreeInfo, RpcEvents,
} from '@swarmide/shared';
import type { QueuedMessageItem } from './timelineTypes';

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
export type SeatPlanMap = Record<string, SeatPlanView>;
export const EMPTY_SEAT_PLANS: SeatPlanMap = Object.freeze({}) as SeatPlanMap;
export const EMPTY_QUEUED_MESSAGES: QueuedMessageItem[] = [];
export const DEFAULT_DRAFT_CONFIG: DraftTaskConfig = {
  projectDir: null,
  model: { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' },
  permission: 'auto_edit',
};
const VALID_PERMISSIONS = new Set<PermissionProfile>(['read_only', 'ask', 'auto_edit', 'full_access']);

type ProjectionName = 'assignment/updated' | 'attention/updated' | 'turn/summary' | 'idleRoster/updated';
export type TaskProjectionEvent = {
  [K in ProjectionName]: { kind: K; eventSeq: number } & RpcEvents[K];
}[ProjectionName];

export function isTaskProjection(item: BufferedEvent): item is TaskProjectionEvent {
  return item.kind === 'assignment/updated' || item.kind === 'attention/updated' || item.kind === 'turn/summary'
    || item.kind === 'idleRoster/updated';
}

export function projectionKey(item: TaskProjectionEvent): string {
  switch (item.kind) {
    case 'assignment/updated': return `${item.kind}:${item.assignment.id}`;
    case 'turn/summary': return `${item.kind}:${item.summary.kernelTurnId}`;
    default: return item.kind;
  }
}

export function applyTaskProjection(snapshot: TaskSnapshot, item: TaskProjectionEvent): TaskSnapshot {
  switch (item.kind) {
    case 'assignment/updated': return { ...snapshot, assignments: upsertByKey(snapshot.assignments, item.assignment, (a) => a.id === item.assignment.id) };
    case 'turn/summary': return { ...snapshot, turnSummaries: upsertByKey(snapshot.turnSummaries ?? [], item.summary, (s) => s.kernelTurnId === item.summary.kernelTurnId) };
    case 'attention/updated': return { ...snapshot, attention: item.items };
    case 'idleRoster/updated': return { ...snapshot, idleRosterSeatIds: item.idleSeatIds };
  }
}

export type BufferedEvent =
  | { eventSeq: number; kind: 'task/updated'; task: Task }
  | { eventSeq: number; kind: 'seat/updated'; seat: Seat }
  | { eventSeq: number; kind: 'session/updated'; session: EngineSession }
  | { eventSeq: number; kind: 'board/appended' | 'board/updated'; event: BoardEvent }
  | { eventSeq: number; kind: 'approval/updated'; approval: ApprovalRequest }
  | { eventSeq: number; kind: 'worktree/updated'; worktree: WorktreeInfo }
  | { eventSeq: number; kind: 'queue/updated'; taskId: TaskId; queue: QueuedMessage[] }
  | { eventSeq: number; kind: 'seatPlan/updated'; taskId: TaskId; seatId: SeatId; plan: SeatPlanView | null }
  | TaskProjectionEvent
  | ({ eventSeq: number; kind: 'turn/item' } & TurnItemEvent)
  | { eventSeq: number; kind: 'engine/event'; taskId: TaskId; seatId: SeatId; event: EngineEvent };

export const filterVisibleNotices = (notices: NoticeBanner[], activeTaskId: TaskId | null): NoticeBanner[] =>
  notices.filter((n) => n.taskId === null || n.taskId === activeTaskId);

export function omitKey<V>(rec: Record<string, V>, key: string): Record<string, V> {
  if (!(key in rec)) return rec;
  const next = { ...rec };
  delete next[key];
  return next;
}

function readStorageJson(kind: 'localStorage' | 'sessionStorage', key: string): unknown {
  try {
    const raw = window[kind]?.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

function writeStorageJson(kind: 'localStorage' | 'sessionStorage', key: string, value: unknown): void {
  try { window[kind]?.setItem(key, JSON.stringify(value)); } catch { /* ignore */ }
}

export function loadDraftConfig(): DraftTaskConfig {
  const p = readStorageJson('localStorage', DRAFT_PREFS_KEY) as Partial<DraftTaskConfig> | null;
  if (!p || typeof p !== 'object') return DEFAULT_DRAFT_CONFIG;
  return {
    projectDir: typeof p.projectDir === 'string' && p.projectDir.trim() ? p.projectDir : null,
    model: p.model && typeof p.model.backend === 'string' && typeof p.model.modelId === 'string' ? p.model : DEFAULT_DRAFT_CONFIG.model,
    permission: p.permission && VALID_PERMISSIONS.has(p.permission) ? p.permission : DEFAULT_DRAFT_CONFIG.permission,
  };
}

export const saveDraftConfig = (cfg: DraftTaskConfig): void => writeStorageJson('localStorage', DRAFT_PREFS_KEY, cfg);

export function loadTimelineActivityModes(): Record<string, TimelineActivityMode> {
  const parsed = readStorageJson('sessionStorage', TIMELINE_ACTIVITY_MODE_KEY);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out: Record<string, TimelineActivityMode> = {};
  for (const [k, v] of Object.entries(parsed)) if (v === 'main' || v === 'all') out[k] = v;
  return out;
}

export const saveTimelineActivityModes = (modes: Record<string, TimelineActivityMode>): void =>
  writeStorageJson('sessionStorage', TIMELINE_ACTIVITY_MODE_KEY, modes);

export function countDiffStats(unifiedDiff: string): { additions: number; deletions: number } {
  let additions = 0, deletions = 0;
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
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

type AttentionGate = Extract<AttentionItem, { source: 'gate' }>;
export const attentionGates = (items: readonly AttentionItem[] = []): AttentionGate[] =>
  items.filter((item) => item.source === 'gate');
export const attentionApprovals = (items: readonly AttentionItem[] = []): ApprovalRequest[] =>
  items.flatMap((item) => item.source === 'approval' ? [item.detail] : []);

export function attentionGateEvent(item: AttentionGate): BoardEvent {
  return {
    taskId: item.taskId, seq: item.id, kind: 'gate',
    from: item.actor === 'kernel' ? { kind: 'kernel' } : { kind: 'seat', seatId: item.actor },
    body: item.summary, payload: item.detail, fromSnapshot: item.fromSnapshot ?? null,
    to: [], refs: [], turnId: null, kernelTurnId: null, createdAt: item.createdAt,
  };
}

/** Upserts or removes one `TaskSummary` by `taskId` while preserving kernel `updatedAt DESC` order. */
export function applyTaskSummaryUpdate(tasks: readonly TaskSummary[], taskId: TaskId, summary: TaskSummary | null): TaskSummary[] {
  const existingIdx = tasks.findIndex((t) => t.id === taskId);
  if (!summary || summary.status === 'archived') {
    return existingIdx < 0 ? (tasks as TaskSummary[]) : tasks.filter((t) => t.id !== taskId);
  }
  const next = existingIdx >= 0
    ? tasks.map((t, i) => (i === existingIdx ? summary : t))
    : [summary, ...tasks];
  return next.slice().sort((a, b) => b.updatedAt - a.updatedAt);
}

function toResumableSessionHint(session: EngineSession): ResumableSessionHint {
  return {
    sessionId: session.id,
    nativeId: session.nativeId,
    backend: session.backend,
    model: session.model,
    state: session.state,
    createdAt: session.createdAt,
  };
}

export function applyBoardEventToSnapshot(snapshot: TaskSnapshot, event: BoardEvent): TaskSnapshot {
  const headSeq = snapshot.headSeq === null || event.seq > snapshot.headSeq ? event.seq : snapshot.headSeq;
  let seatSessionHints = snapshot.seatSessionHints;

  if (isContextResetEvent(event)) {
    const p = event.payload as { seatId?: unknown; previousSessionId?: unknown };
    if (typeof p.seatId === 'string') {
      const seatId = p.seatId as SeatId;
      const prev = seatSessionHints?.[seatId];
      const nextSeq = prev?.lastContextResetSeq == null || event.seq > prev.lastContextResetSeq ? event.seq : prev.lastContextResetSeq;
      const nextAt = prev?.lastContextResetAt == null || event.createdAt > prev.lastContextResetAt ? event.createdAt : prev.lastContextResetAt;
      const cur = prev?.resumableSession ?? null;
      const invalidated = cur !== null && (p.previousSessionId === cur.sessionId || event.createdAt >= cur.createdAt);
      const nextHint: SeatSessionHint = {
        resumableSession: invalidated ? null : cur,
        lastContextResetSeq: nextSeq,
        lastContextResetAt: nextAt,
      };
      seatSessionHints = { ...(seatSessionHints ?? {}), [seatId]: nextHint };
    }
  }

  if (headSeq === snapshot.headSeq && seatSessionHints === snapshot.seatSessionHints) return snapshot;
  return {
    ...snapshot,
    headSeq,
    ...(seatSessionHints !== snapshot.seatSessionHints ? { seatSessionHints } : {}),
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

export function applySeatToSnapshot(snapshot: TaskSnapshot, seat: Seat): TaskSnapshot {
  const seats = upsertSeat(snapshot.seats, seat);
  if (!snapshot.seatSessionHints || !seat.currentSessionId) return { ...snapshot, seats };
  const liveSession = snapshot.sessions.find((s) => s.id === seat.currentSessionId);
  if (!liveSession) return { ...snapshot, seats };
  const prev = snapshot.seatSessionHints[seat.id];
  if (prev?.resumableSession?.sessionId === liveSession.id) return { ...snapshot, seats };
  const nextHint: SeatSessionHint = {
    resumableSession: toResumableSessionHint(liveSession),
    lastContextResetSeq: prev?.lastContextResetSeq ?? null,
    lastContextResetAt: prev?.lastContextResetAt ?? null,
  };
  return { ...snapshot, seats, seatSessionHints: { ...snapshot.seatSessionHints, [seat.id]: nextHint } };
}

function isBetterResumableCandidate(incoming: EngineSession, current: ResumableSessionHint | null): boolean {
  if (!current) return true;
  const inHasNative = Boolean(incoming.nativeId);
  const curHasNative = Boolean(current.nativeId);
  if (inHasNative !== curHasNative) return inHasNative;
  return incoming.createdAt > current.createdAt;
}

export function applySessionToSnapshot(snapshot: TaskSnapshot, session: EngineSession): TaskSnapshot {
  const wasKnown = snapshot.sessions.some((s) => s.id === session.id);
  const sessions = upsertSession(snapshot.sessions, session);
  if (!snapshot.seatSessionHints) return { ...snapshot, sessions };
  const seatId = session.seatId;
  const prev = snapshot.seatSessionHints[seatId];
  const seat = snapshot.seats.find((s) => s.id === seatId);
  const resetAt = prev?.lastContextResetAt ?? null;
  const resetEverOccurred = prev?.lastContextResetSeq != null || resetAt !== null;
  const isLiveState = session.state === 'starting' || session.state === 'ready';
  const afterReset = resetAt === null || session.createdAt > resetAt;

  let nextResumable = prev?.resumableSession ?? null;
  if (seat?.currentSessionId === session.id) {
    nextResumable = toResumableSessionHint(session);
  } else if (prev?.resumableSession?.sessionId === session.id) {
    if (session.nativeId || isLiveState) {
      nextResumable = toResumableSessionHint(session);
    } else {
      // Closed/crashed without nativeId: match kernel computeSeatSessionHints (newest nativeId, else newest).
      const own = sessions
        .filter((s) => s.seatId === seatId && (resetAt === null || s.createdAt > resetAt))
        .sort((a, b) => b.createdAt - a.createdAt);
      const fallback = own.find((s) => s.nativeId) ?? own[0] ?? session;
      nextResumable = toResumableSessionHint(fallback);
    }
  } else if (isLiveState && afterReset) {
    nextResumable = toResumableSessionHint(session);
  } else if ((!wasKnown || !resetEverOccurred) && afterReset && isBetterResumableCandidate(session, nextResumable)) {
    nextResumable = toResumableSessionHint(session);
  }

  const nextHint: SeatSessionHint = {
    resumableSession: nextResumable,
    lastContextResetSeq: prev?.lastContextResetSeq ?? null,
    lastContextResetAt: resetAt,
  };
  return { ...snapshot, sessions, seatSessionHints: { ...snapshot.seatSessionHints, [seatId]: nextHint } };
}
export const upsertQuotaSnapshot = (prev: QuotaSnapshot[], incoming: QuotaSnapshot): QuotaSnapshot[] => {
  const cleaned = incoming.backend === 'antigravity'
    ? prev
    : prev.filter((q) => q.backend !== incoming.backend || (incoming.group === null) === (q.group === null));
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
  const nextFile: CapturedDiffFile = event.unifiedDiff === null
    ? (existing?.unifiedDiff !== null && existing
        ? { ...existing, seatId, updatedAt: event.at }
        : { path: event.path, unifiedDiff: null, additions: null, deletions: null, seatId, updatedAt: event.at })
    : { path: event.path, unifiedDiff: event.unifiedDiff, ...countDiffStats(event.unifiedDiff), seatId, updatedAt: event.at };
  return { ...prev, [taskId]: upsertByKey(list, nextFile, (f) => f.path === event.path) };
}

export function foldBufferedSnapshotEvents(
  taskId: TaskId, extendedSnap: TaskSnapshot, eventsRes: BoardEvent[], postSnapBuffer: BufferedEvent[],
): FoldedSnapshotBundle {
  let mergedSnap: TaskSnapshot = {
    ...extendedSnap, seats: [...extendedSnap.seats], sessions: [...extendedSnap.sessions],
    worktrees: [...extendedSnap.worktrees],
    ...(extendedSnap.seatSessionHints ? { seatSessionHints: { ...extendedSnap.seatSessionHints } } : {}),
  };
  let mergedEvents = [...eventsRes];
  let seatTouchedDuringFetch = false;
  let mergedQueue: QueuedMessageItem[] | undefined = Array.isArray(extendedSnap.queue) ? [...extendedSnap.queue] : undefined;

  for (const item of postSnapBuffer) {
    if (item.kind === 'task/updated' && item.task.id === taskId) mergedSnap = { ...mergedSnap, task: item.task };
    else if (item.kind === 'seat/updated' && item.seat.taskId === taskId) { mergedSnap = applySeatToSnapshot(mergedSnap, item.seat); seatTouchedDuringFetch = true; }
    else if (item.kind === 'session/updated' && item.session.taskId === taskId) mergedSnap = applySessionToSnapshot(mergedSnap, item.session);
    else if ((item.kind === 'board/appended' || item.kind === 'board/updated') && item.event.taskId === taskId) {
      mergedEvents = mergeBoardEvents(mergedEvents, [item.event]);
      mergedSnap = applyBoardEventToSnapshot(mergedSnap, item.event);
    } else if (item.kind === 'worktree/updated' && item.worktree.taskId === taskId) mergedSnap = { ...mergedSnap, worktrees: upsertWorktree(mergedSnap.worktrees, item.worktree) };
    else if (item.kind === 'queue/updated' && item.taskId === taskId) mergedQueue = item.queue;
    else if (isTaskProjection(item) && item.taskId === taskId) mergedSnap = applyTaskProjection(mergedSnap, item);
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
    .filter((b) => byBackend.get(b)?.length)
    .map((b) => ({ backend: b, models: byBackend.get(b)!, fetchedAt: now, error: null }));
}

export const upsertQueuedMessageInMap = (prev: Record<string, QueuedMessageItem[]>, taskId: TaskId, item: QueuedMessageItem) =>
  ({ ...prev, [taskId]: upsertByKey(prev[taskId] ?? [], item, (m) => m.id === item.id) });

export function removeQueuedMessageFromMap(prev: Record<string, QueuedMessageItem[]>, taskId: TaskId, queueId: QueuedMessageId): Record<string, QueuedMessageItem[]> {
  const list = prev[taskId];
  if (!list) return prev;
  const nextList = list.filter((m) => m.id !== queueId);
  return nextList.length === 0 ? omitKey(prev, taskId) : { ...prev, [taskId]: nextList };
}

export function getActiveSeat(snapshot: TaskSnapshot | null, focusSeatId: SeatId | null): Seat | null {
  if (!snapshot) return null;
  return (focusSeatId && snapshot.seats.find((s) => s.id === focusSeatId))
    || snapshot.seats.find((s) => s.id === snapshot.task.leadSeatId)
    || snapshot.seats[0]
    || null;
}

export function isContextResetEvent(ev: BoardEvent): boolean {
  return ev.kind === 'system' && typeof ev.payload === 'object' && ev.payload !== null && (ev.payload as { type?: unknown }).type === 'context_reset';
}

function isSessionInvalidatedByReset(snapshot: TaskSnapshot, candidate: EngineSession, seatId: SeatId, boardEvents?: readonly BoardEvent[]): boolean {
  if (!boardEvents?.length) return false;
  const taskId = snapshot.task?.id;
  return boardEvents.some((ev) => {
    if (!isContextResetEvent(ev) || (taskId && ev.taskId && ev.taskId !== taskId)) return false;
    const p = ev.payload as { seatId?: unknown; previousSessionId?: unknown };
    return p.seatId === seatId && (p.previousSessionId === candidate.id || ev.createdAt >= candidate.createdAt);
  });
}

function newestHistoricalSession(snapshot: TaskSnapshot, seatId: SeatId, boardEvents?: readonly BoardEvent[]): EngineSession | null {
  const own = snapshot.sessions
    .filter((s) => s.seatId === seatId && !isSessionInvalidatedByReset(snapshot, s, seatId, boardEvents))
    .sort((a, b) => b.createdAt - a.createdAt);
  return own.find((s) => s.nativeId) ?? own[0] ?? null;
}

export function getSeatSession(snapshot: TaskSnapshot | null, seat: Seat | null, boardEvents?: readonly BoardEvent[]): EngineSession | null {
  if (!snapshot || !seat) return null;
  if (seat.currentSessionId) {
    const found = snapshot.sessions.find((s) => s.id === seat.currentSessionId);
    if (found) return found;
  }
  if (snapshot.seatSessionHints && Object.prototype.hasOwnProperty.call(snapshot.seatSessionHints, seat.id)) {
    const hint = snapshot.seatSessionHints[seat.id];
    if (!hint?.resumableSession) return null;
    return snapshot.sessions.find((s) => s.id === hint.resumableSession!.sessionId) ?? null;
  }
  // Fallback for synthetic test snapshots that do not carry kernel `seatSessionHints`.
  return newestHistoricalSession(snapshot, seat.id, boardEvents);
}

export const taskTodoCount = (task: Pick<TaskSummary, 'todoCount'>): number => task.todoCount;
