import type {
  ApprovalRequest,
  AttentionItem,
  BoardEvent,
  EngineEvent,
  EngineSession,
  MentionCandidate,
  ModelRef,
  NormEvent,
  PermissionProfile,
  QueuedMessage,
  QueuedMessageId,
  QuotaSnapshot,
  RpcEvents,
  Seat,
  SeatId,
  SeatPlanView,
  Task,
  TaskId,
  TaskSnapshot,
  TaskSummary,
  TurnItemEvent,
  WorktreeInfo,
} from '@swarmide/shared';
import type { QueuedMessageItem } from './timelineTypes';

export type PrimaryNav = 'task' | 'roles' | 'settings';
export type CenterTab = 'chat' | 'board' | 'diff' | 'files' | 'preview';
export type TimelineActivityMode = 'main' | 'all';
export const DEFAULT_TIMELINE_ACTIVITY_MODE: TimelineActivityMode = 'main';

export interface DraftTaskConfig {
  projectDir: string | null;
  model: ModelRef;
  permission: PermissionProfile;
  /** Whether a newly created task runs its lead in an isolated worktree (default false, remembered per project). */
  isolatedWorktree?: boolean;
}
export interface CapturedDiffFile {
  path: string;
  unifiedDiff: string | null;
  additions: number | null;
  deletions: number | null;
  seatId: SeatId | null;
  updatedAt: number;
}
export interface NoticeBanner {
  id: number;
  level: 'info' | 'warn' | 'error';
  message: string;
  taskId: TaskId | null;
  count?: number;
  createdAt?: number;
}
// Live turns, queue and plans are owned by their slices after hydration.
export type ActiveSnapshot = Omit<TaskSnapshot, 'queue' | 'seatPlans' | 'activeTurns'>;
export function activeSnapshot({ queue: _queue, seatPlans: _plans, activeTurns: _turns, ...snapshot }: TaskSnapshot): ActiveSnapshot {
  return snapshot;
}
export interface FoldedSnapshotBundle {
  mergedSnap: ActiveSnapshot;
  mergedEvents: BoardEvent[];
  mergedQueue: QueuedMessageItem[] | undefined;
}

export const NOTICE_AUTO_DISMISS_MS: Record<NoticeBanner['level'], number> = { info: 4000, warn: 7000, error: 10000 };
const DRAFT_PREFS_KEY = 'swarmide:draftPrefs:v1';
const ISOLATED_PREFS_KEY = 'swarmide:isolatedWorktreeByProject:v1';
export const TIMELINE_ACTIVITY_MODE_KEY = 'swarmide:timelineActivityMode:v1';
export const EMPTY_MENTIONS: MentionCandidate[] = [];
export type SeatPlanMap = Record<string, SeatPlanView>;
export const EMPTY_SEAT_PLANS: SeatPlanMap = Object.freeze({}) as SeatPlanMap;
export const EMPTY_QUEUED_MESSAGES: QueuedMessageItem[] = [];
const DEFAULT_DRAFT_CONFIG: DraftTaskConfig = {
  projectDir: null,
  model: { backend: 'claude-code', modelId: 'claude-opus-5-6', effort: 'high' },
  permission: 'auto_edit',
  isolatedWorktree: false,
};
const VALID_PERMISSIONS = new Set<PermissionProfile>(['read_only', 'ask', 'auto_edit', 'full_access']);

type ProjectionName =
  | 'sessionHint/updated'
  | 'assignment/updated'
  | 'attention/updated'
  | 'turn/summary'
  | 'idleRoster/updated'
  | 'activity/updated';
export type TaskProjectionEvent = {
  [K in ProjectionName]: { kind: K; eventSeq: number } & RpcEvents[K];
}[ProjectionName];

export function isTaskProjection(item: BufferedEvent): item is TaskProjectionEvent {
  return (
    item.kind === 'sessionHint/updated' ||
    item.kind === 'assignment/updated' ||
    item.kind === 'attention/updated' ||
    item.kind === 'turn/summary' ||
    item.kind === 'idleRoster/updated' ||
    item.kind === 'activity/updated'
  );
}

export function projectionKey(item: TaskProjectionEvent): string {
  switch (item.kind) {
    case 'sessionHint/updated':
      return `${item.kind}:${item.seatId}`;
    case 'assignment/updated':
      return `${item.kind}:${item.assignment.id}`;
    case 'turn/summary':
      return `${item.kind}:${item.summary.kernelTurnId}`;
    default:
      return item.kind;
  }
}

export function applyTaskProjection(snapshot: ActiveSnapshot, item: TaskProjectionEvent): ActiveSnapshot {
  switch (item.kind) {
    case 'sessionHint/updated':
      return { ...snapshot, seatSessionHints: { ...snapshot.seatSessionHints, [item.seatId]: item.hint } };
    case 'assignment/updated':
      return { ...snapshot, assignments: upsertByKey(snapshot.assignments, item.assignment, (a) => a.id === item.assignment.id) };
    case 'turn/summary':
      return {
        ...snapshot,
        turnSummaries: upsertByKey(snapshot.turnSummaries ?? [], item.summary, (s) => s.kernelTurnId === item.summary.kernelTurnId),
      };
    case 'attention/updated':
      return { ...snapshot, attention: item.items };
    case 'idleRoster/updated':
      return { ...snapshot, idleRosterSeatIds: item.idleSeatIds };
    case 'activity/updated':
      return { ...snapshot, activity: item.activity };
  }
}

export type BufferedEvent =
  | { eventSeq: number; kind: 'task/updated'; task: Task }
  | { eventSeq: number; kind: 'seat/updated'; seat: Seat }
  | { eventSeq: number; kind: 'session/updated'; session: EngineSession }
  | { eventSeq: number; kind: 'board/appended' | 'board/updated'; event: BoardEvent }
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
  } catch {
    return null;
  }
}

function writeStorageJson(kind: 'localStorage' | 'sessionStorage', key: string, value: unknown): void {
  try {
    window[kind]?.setItem(key, JSON.stringify(value));
  } catch {
    /* ignore */
  }
}

const normalizeProjectKey = (dir: string | null | undefined): string | null => {
  const trimmed = dir?.trim();
  return !trimmed ? null : trimmed === '/' ? '/' : trimmed.replace(/\/+$/, '');
};

function readIsolatedPrefs(): Record<string, boolean> {
  const parsed = readStorageJson('localStorage', ISOLATED_PREFS_KEY);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(parsed)) if (typeof v === 'boolean') out[k] = v;
  return out;
}

export function loadIsolatedWorktreePref(projectDir: string | null | undefined): boolean {
  const key = normalizeProjectKey(projectDir);
  return key ? readIsolatedPrefs()[key] === true : false;
}

export function saveIsolatedWorktreePref(projectDir: string | null | undefined, enabled: boolean): void {
  const key = normalizeProjectKey(projectDir);
  if (!key) return;
  const prefs = readIsolatedPrefs();
  prefs[key] = enabled;
  writeStorageJson('localStorage', ISOLATED_PREFS_KEY, prefs);
}

export function loadDraftConfig(): DraftTaskConfig {
  const p = readStorageJson('localStorage', DRAFT_PREFS_KEY) as Partial<DraftTaskConfig> | null;
  if (!p || typeof p !== 'object') return DEFAULT_DRAFT_CONFIG;
  const projectDir = typeof p.projectDir === 'string' && p.projectDir.trim() ? p.projectDir : null;
  return {
    projectDir,
    model: p.model && typeof p.model.backend === 'string' && typeof p.model.modelId === 'string' ? p.model : DEFAULT_DRAFT_CONFIG.model,
    permission: p.permission && VALID_PERMISSIONS.has(p.permission) ? p.permission : DEFAULT_DRAFT_CONFIG.permission,
    isolatedWorktree: loadIsolatedWorktreePref(projectDir),
  };
}

export const saveDraftConfig = (cfg: DraftTaskConfig): void =>
  writeStorageJson('localStorage', DRAFT_PREFS_KEY, { projectDir: cfg.projectDir, model: cfg.model, permission: cfg.permission });

export function loadTimelineActivityModes(): Record<string, TimelineActivityMode> {
  const parsed = readStorageJson('sessionStorage', TIMELINE_ACTIVITY_MODE_KEY);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out: Record<string, TimelineActivityMode> = {};
  for (const [k, v] of Object.entries(parsed)) if (v === 'main' || v === 'all') out[k] = v;
  return out;
}

export const saveTimelineActivityModes = (modes: Record<string, TimelineActivityMode>): void =>
  writeStorageJson('sessionStorage', TIMELINE_ACTIVITY_MODE_KEY, modes);

function countDiffStats(unifiedDiff: string): { additions: number; deletions: number } {
  let additions = 0,
    deletions = 0;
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
export const attentionGates = (items: readonly AttentionItem[] = []): AttentionGate[] => items.filter((item) => item.source === 'gate');
export const attentionApprovals = (items: readonly AttentionItem[] = []): ApprovalRequest[] =>
  items.flatMap((item) => (item.source === 'approval' ? [item.detail] : []));

/** Upserts or removes one `TaskSummary` by `taskId` while preserving kernel `updatedAt DESC` order. */
export function applyTaskSummaryUpdate(tasks: readonly TaskSummary[], taskId: TaskId, summary: TaskSummary | null): TaskSummary[] {
  const existingIdx = tasks.findIndex((t) => t.id === taskId);
  if (!summary || summary.status === 'archived') {
    return existingIdx < 0 ? (tasks as TaskSummary[]) : tasks.filter((t) => t.id !== taskId);
  }
  const next = existingIdx >= 0 ? tasks.map((t, i) => (i === existingIdx ? summary : t)) : [summary, ...tasks];
  return next.slice().sort((a, b) => b.updatedAt - a.updatedAt);
}

export function applyBoardEventToSnapshot(snapshot: ActiveSnapshot, event: BoardEvent): ActiveSnapshot {
  return snapshot.headSeq === null || event.seq > snapshot.headSeq ? { ...snapshot, headSeq: event.seq } : snapshot;
}

function upsertByKey<T>(list: T[], incoming: T, match: (item: T) => boolean): T[] {
  const idx = list.findIndex(match);
  if (idx < 0) return [...list, incoming];
  const next = list.slice();
  next[idx] = incoming;
  return next;
}

export const upsertSeat = (seats: Seat[], incoming: Seat): Seat[] => upsertByKey(seats, incoming, (s) => s.id === incoming.id);
export const upsertSession = (sessions: EngineSession[], incoming: EngineSession): EngineSession[] =>
  upsertByKey(sessions, incoming, (s) => s.id === incoming.id);
export const upsertWorktree = (list: WorktreeInfo[], incoming: WorktreeInfo): WorktreeInfo[] =>
  incoming.state === 'removed'
    ? list.filter((w) => w.path !== incoming.path)
    : upsertByKey(list, incoming, (w) => w.seatId === incoming.seatId);

export function applySeatToSnapshot(snapshot: ActiveSnapshot, seat: Seat): ActiveSnapshot {
  return { ...snapshot, seats: upsertSeat(snapshot.seats, seat) };
}

export function applySessionToSnapshot(snapshot: ActiveSnapshot, session: EngineSession): ActiveSnapshot {
  return { ...snapshot, sessions: upsertSession(snapshot.sessions, session) };
}
export const upsertQuotaSnapshot = (prev: QuotaSnapshot[], incoming: QuotaSnapshot): QuotaSnapshot[] => {
  const cleaned =
    incoming.backend === 'antigravity'
      ? prev
      : prev.filter((q) => q.backend !== incoming.backend || (incoming.group === null) === (q.group === null));
  return upsertByKey(cleaned, incoming, (q) => q.backend === incoming.backend && q.group === incoming.group);
};

export function applyApprovalToPending(list: ApprovalRequest[], incoming: ApprovalRequest): ApprovalRequest[] {
  const remaining = list.filter((a) => a.id !== incoming.id);
  return incoming.state === 'pending' ? [...remaining, incoming] : remaining;
}

export function applyCapturedDiffEvent(
  prev: Record<string, CapturedDiffFile[]>,
  taskId: TaskId,
  seatId: SeatId,
  event: Extract<NormEvent, { type: 'diff' }>,
): Record<string, CapturedDiffFile[]> {
  const list = prev[taskId] ?? [];
  const existing = list.find((f) => f.path === event.path) ?? null;
  const nextFile: CapturedDiffFile =
    event.unifiedDiff === null
      ? existing?.unifiedDiff !== null && existing
        ? { ...existing, seatId, updatedAt: event.at }
        : { path: event.path, unifiedDiff: null, additions: null, deletions: null, seatId, updatedAt: event.at }
      : { path: event.path, unifiedDiff: event.unifiedDiff, ...countDiffStats(event.unifiedDiff), seatId, updatedAt: event.at };
  return { ...prev, [taskId]: upsertByKey(list, nextFile, (f) => f.path === event.path) };
}

export function foldBufferedSnapshotEvents(
  taskId: TaskId,
  extendedSnap: TaskSnapshot,
  eventsRes: BoardEvent[],
  postSnapBuffer: BufferedEvent[],
): FoldedSnapshotBundle {
  let mergedSnap: ActiveSnapshot = activeSnapshot(extendedSnap);
  const incoming: BoardEvent[] = [];
  let mergedQueue: QueuedMessageItem[] | undefined = Array.isArray(extendedSnap.queue) ? [...extendedSnap.queue] : undefined;

  for (const item of postSnapBuffer) {
    if (item.kind === 'task/updated' && item.task.id === taskId) mergedSnap = { ...mergedSnap, task: item.task };
    else if (item.kind === 'seat/updated' && item.seat.taskId === taskId) {
      mergedSnap = applySeatToSnapshot(mergedSnap, item.seat);
    } else if (item.kind === 'session/updated' && item.session.taskId === taskId)
      mergedSnap = applySessionToSnapshot(mergedSnap, item.session);
    else if ((item.kind === 'board/appended' || item.kind === 'board/updated') && item.event.taskId === taskId) {
      incoming.push(item.event);
      mergedSnap = applyBoardEventToSnapshot(mergedSnap, item.event);
    } else if (item.kind === 'worktree/updated' && item.worktree.taskId === taskId)
      mergedSnap = { ...mergedSnap, worktrees: upsertWorktree(mergedSnap.worktrees, item.worktree) };
    else if (item.kind === 'queue/updated' && item.taskId === taskId) mergedQueue = item.queue;
    else if (isTaskProjection(item) && item.taskId === taskId) mergedSnap = applyTaskProjection(mergedSnap, item);
  }
  return { mergedSnap, mergedEvents: incoming.length ? mergeBoardEvents(eventsRes, incoming) : eventsRes, mergedQueue };
}

export const upsertQueuedMessageInMap = (prev: Record<string, QueuedMessageItem[]>, taskId: TaskId, item: QueuedMessageItem) => ({
  ...prev,
  [taskId]: upsertByKey(prev[taskId] ?? [], item, (m) => m.id === item.id),
});

export function removeQueuedMessageFromMap(
  prev: Record<string, QueuedMessageItem[]>,
  taskId: TaskId,
  queueId: QueuedMessageId,
): Record<string, QueuedMessageItem[]> {
  const list = prev[taskId];
  if (!list) return prev;
  const nextList = list.filter((m) => m.id !== queueId);
  return nextList.length === 0 ? omitKey(prev, taskId) : { ...prev, [taskId]: nextList };
}

export function getActiveSeat(snapshot: ActiveSnapshot | null, focusSeatId: SeatId | null): Seat | null {
  if (!snapshot) return null;
  return (
    (focusSeatId && snapshot.seats.find((s) => s.id === focusSeatId)) ||
    snapshot.seats.find((s) => s.id === snapshot.task.leadSeatId) ||
    snapshot.seats[0] ||
    null
  );
}

export function getSeatSession(snapshot: ActiveSnapshot | null, seat: Seat | null): EngineSession | null {
  if (!snapshot || !seat) return null;
  const id = seat.currentSessionId ?? snapshot.seatSessionHints[seat.id]?.resumableSession?.sessionId;
  return id ? (snapshot.sessions.find((s) => s.id === id) ?? null) : null;
}

/** Work that quitting, sleeping or archiving would cut off: turns, delivery checks and background commands. */
export const isTaskBusy = (task: Pick<TaskSummary, 'anyRunning' | 'activityState' | 'backgroundTaskCount'>): boolean =>
  task.anyRunning || task.activityState === 'checking' || task.backgroundTaskCount > 0;

export const taskTodoCount = (task: Pick<TaskSummary, 'todoCount'>): number => task.todoCount;
