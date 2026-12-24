import type { AbsPath, KernelClient, MentionCandidate, ModelRef, Seat, TaskId } from '@swarmide/shared';
import { EMPTY_EXPERIENCE_STATE, normalizeWorkspacePath, type WorkspaceExperienceState } from '../experienceHelper';
import { EMPTY_LIVE_STREAMS } from '../streamState';
import type { SwarmActions, SwarmContextValue, SwarmState } from '../swarmTypes';
import type { QueuedMessageItem } from '../timelineTypes';
import {
  type ActiveSnapshot,
  DEFAULT_TIMELINE_ACTIVITY_MODE,
  EMPTY_MENTIONS,
  EMPTY_SEAT_PLANS,
  EMPTY_QUEUED_MESSAGES,
  loadDraftConfig,
  loadTimelineActivityModes,
  omitKey,
  taskTodoCount,
} from '../taskState';

export type StreamBatchMode = 'raf' | 'sync';

export const SKIP = { skipEffects: true } as const;
export const DRAFT_PANEL_KEY = '__draft__';
export const TASK_NOT_CONNECTED_ERR = '当前任务未连接内核，请重试';
/** Trailing-edge window used to coalesce event-driven `task/list` refreshes. */
export const TASK_LIST_COALESCE_MS = 150;
/** Upper bound of `board/page` requests a single jumpToSeq may issue (200 events each). */
export const JUMP_MAX_PAGES = 50;
export const BOARD_PAGE_LIMIT = 200;
export const EMPTY_ACTIVE_TASK_PATCH: Partial<SwarmState> = {
  snapshot: null,
  boardEvents: [],

  seatPlans: EMPTY_SEAT_PLANS,
  focusSeatId: null,
  drawerSeatId: null,
  inspectedTool: null,
};

export const errorMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

export const isSameModelRef = (a: ModelRef, b: ModelRef): boolean =>
  a.backend === b.backend && a.modelId === b.modelId && (a.effort ?? null) === (b.effort ?? null);

/** Bounded ring of recent kernel events, used to tell "did an event already cover my mutation?". */
export class EventRing<E> {
  seq = 0;
  private readonly items: { seq: number; ev: E }[] = [];
  constructor(private readonly limit: number) {}
  push(ev: E): void {
    this.items.push({ seq: ++this.seq, ev });
    if (this.items.length > this.limit) this.items.splice(0, this.items.length - this.limit);
  }
  hasSince(beforeSeq: number, pred: (ev: E) => boolean): boolean {
    return this.items.some((item) => item.seq > beforeSeq && pred(item.ev));
  }
}

function defaultBatchMode(): StreamBatchMode {
  const isTest =
    (typeof process !== 'undefined' && Boolean(process.env?.VITEST)) ||
    (typeof import.meta !== 'undefined' && (import.meta as { env?: { MODE?: string } }).env?.MODE === 'test');
  return isTest ? 'sync' : 'raf';
}

function initialState(client: KernelClient | null): SwarmState {
  const draftConfig = loadDraftConfig();
  return {
    client,
    runtimeInfo: null,
    connectionError: null,
    loading: true,
    switchingTask: false,
    primaryNav: 'task',
    centerTab: 'chat',
    timelineActivityMode: DEFAULT_TIMELINE_ACTIVITY_MODE,
    timelineActivityModeByTask: loadTimelineActivityModes(),
    rightPanelOpen: false,
    searchOpen: false,
    paletteOpen: false,
    fileOpenRequest: null,
    previewRequest: null,
    draftConfig,
    approvalTrayOpen: false,
    capabilities: [],
    modelLists: [],
    quotas: [],
    tasks: [],
    taskSeenById: {},
    activeTaskId: null,
    snapshot: null,
    boardEvents: [],
    seatPlans: EMPTY_SEAT_PLANS,

    draftMentionCandidates: EMPTY_MENTIONS,
    liveStreams: EMPTY_LIVE_STREAMS,
    liveStreamsByTask: {},
    queuedMessages: EMPTY_QUEUED_MESSAGES,
    queuedMessagesByTask: {},
    inspectedTool: null,
    capturedDiffsByTask: {},
    allPendingApprovals: [],
    decisionTodoByTask: {},
    globalPendingCount: 0,
    notices: [],
    pendingSeatModels: {},
    focusSeatId: null,
    drawerSeatId: null,
    highlightedSeq: null,
    deliveryFocus: null,
    actionDockFocus: null,
    activeProjectDir: draftConfig.projectDir,
    experienceChangeSeq: 0,
    experienceEntries: EMPTY_EXPERIENCE_STATE.entries,
    experienceMirrorDir: EMPTY_EXPERIENCE_STATE.mirrorDir,
    experienceSeatHandles: EMPTY_EXPERIENCE_STATE.seatHandles,
    experienceOverThreshold: EMPTY_EXPERIENCE_STATE.overThreshold,
    experienceLoading: EMPTY_EXPERIENCE_STATE.loading,
    experienceError: EMPTY_EXPERIENCE_STATE.error,
  };
}

/**
 * Shared sync context: the single state container plus every generation / request-epoch guard
 * that slices consult to drop stale responses. Slices own their private bookkeeping; anything
 * read by more than one slice (or by the state derivation in `setState`) lives here.
 */
export class SyncContext {
  state: SwarmState;
  readonly batchMode: StreamBatchMode;
  disposed = false;
  private readonly listeners = new Set<() => void>();
  private contextCache: SwarmContextValue | null = null;
  /** Run after every committed (non-SKIP) state change with the current draft project dir. */
  onCommitEffects: ((draftDir: string | null) => void) | null = null;

  // ---- Generation guards ----
  /** Bumped on every (re)connect / disconnect / dispose; async work captured under an older gen is dropped. */
  connectionGen = 0;
  /** 0 until the current client finished bootstrapping; gates experience workspace sync. */
  bootstrapGen = 0;
  /** Bumped whenever the active task changes; invalidates in-flight jumps and their delayed effects. */
  navGen = 0;
  /**
   * Lowest seq of the contiguous board window loaded for the active task (all events >= floor are
   * present; 0 = full history). Cleared whenever the active task (and thus the window) changes. Out-of-window
   * `board/updated` events can sit below it, so the min loaded seq is not a valid paging cursor.
   */
  readonly boardFloorByTask = new Map<string, number>();
  // ---- Inputs of derived state (owned by slices, read by setState) ----
  readonly manualRightPanelByTask = new Map<string, boolean>();
  workspaceMentions: { projectDir: string; candidates: MentionCandidate[] } | null = null;
  rawExpState: WorkspaceExperienceState = EMPTY_EXPERIENCE_STATE;
  private seatHandlesByTask: Record<string, Record<string, string>> = {};

  constructor(injectedClient: KernelClient | undefined, batchMode: StreamBatchMode | undefined) {
    this.batchMode = batchMode ?? defaultBatchMode();
    this.state = initialState(injectedClient ?? null);
  }

  resetConnection() {
    this.seatHandlesByTask = {};
    this.boardFloorByTask.clear();
    this.workspaceMentions = null;
    this.bootstrapGen = 0;
    this.setState(
      {
        ...EMPTY_ACTIVE_TASK_PATCH,
        client: null,
        activeTaskId: null,
        switchingTask: false,
        loading: true,
        connectionError: null,
        tasks: [],
        pendingSeatModels: {},
        liveStreamsByTask: {},
        queuedMessagesByTask: {},
        capturedDiffsByTask: {},
        allPendingApprovals: [],
        decisionTodoByTask: {},
        actionDockFocus: null,
        deliveryFocus: null,
      },
      SKIP,
    );
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getContextValue(actions: SwarmActions): SwarmContextValue {
    return (this.contextCache ??= { ...this.state, ...actions });
  }

  private emit(): void {
    this.contextCache = null;
    for (const l of this.listeners) l();
  }

  setState(patch: Partial<SwarmState>, opts?: { skipEffects?: boolean; deferEmit?: boolean }): void {
    if (this.disposed) return;
    const prev = this.state;
    const next: SwarmState = { ...prev, ...patch };
    const tid = next.activeTaskId;
    const taskChanged = tid !== prev.activeTaskId;

    if (taskChanged || next.snapshot !== prev.snapshot || next.tasks !== prev.tasks || next.draftConfig !== prev.draftConfig) {
      next.activeProjectDir = computeActiveProjectDir(next);
    }
    if (taskChanged && !('highlightedSeq' in patch)) next.highlightedSeq = null;
    if (taskChanged || next.liveStreamsByTask !== prev.liveStreamsByTask) {
      next.liveStreams = (tid && next.liveStreamsByTask[tid]) || EMPTY_LIVE_STREAMS;
    }
    if (taskChanged || next.timelineActivityModeByTask !== prev.timelineActivityModeByTask) {
      next.timelineActivityMode = (tid && next.timelineActivityModeByTask[tid]) || DEFAULT_TIMELINE_ACTIVITY_MODE;
    }
    if (taskChanged || next.queuedMessagesByTask !== prev.queuedMessagesByTask) {
      next.queuedMessages = (tid && next.queuedMessagesByTask[tid]) || EMPTY_QUEUED_MESSAGES;
    }
    if (next.tasks !== prev.tasks) next.globalPendingCount = next.tasks.reduce((acc, t) => acc + taskTodoCount(t), 0);
    if (!('rightPanelOpen' in patch) && (next.centerTab !== prev.centerTab || taskChanged || next.snapshot !== prev.snapshot)) {
      next.rightPanelOpen = this.computeRightPanelOpen(next);
    }

    const exp = this.computeScopedExperience(next.activeProjectDir, next.client);
    next.experienceEntries = exp.entries;
    next.experienceMirrorDir = exp.mirrorDir;
    next.experienceSeatHandles = exp.seatHandles;
    next.experienceOverThreshold = exp.overThreshold;
    next.experienceLoading = exp.loading;
    next.experienceError = exp.error;

    const draftDir = tid || next.switchingTask ? null : next.draftConfig.projectDir;
    next.draftMentionCandidates = this.workspaceMentions?.projectDir === draftDir ? this.workspaceMentions.candidates : EMPTY_MENTIONS;

    if (
      next.liveStreamsByTask === prev.liveStreamsByTask &&
      !(Object.keys(next) as (keyof SwarmState)[]).some((k) => !Object.is(prev[k], next[k]))
    )
      return;

    this.state = next;
    if (taskChanged) {
      this.navGen++;
      // boardEvents only ever holds the active task's window, which a task change discards;
      // the floor describes that window, so it must die with it (never reused on a later revisit).
      this.boardFloorByTask.clear();
    }
    if (opts?.deferEmit)
      queueMicrotask(() => {
        if (!this.disposed) this.emit();
      });
    else this.emit();

    if (!opts?.skipEffects) this.onCommitEffects?.(draftDir);
  }

  /** Re-runs derivation (experience scope, draft mentions) after a slice mutated a derived input. */
  refreshDerived(): void {
    this.setState({}, SKIP);
  }

  patchActiveSnap(taskId: TaskId, updater: (snap: ActiveSnapshot) => ActiveSnapshot, skipEffects = true): void {
    if (taskId === this.state.activeTaskId && this.state.snapshot?.task.id === taskId) {
      this.setState({ snapshot: updater(this.state.snapshot) }, { skipEffects });
    }
  }

  hydrateQueuedMessages(taskId: TaskId, items: QueuedMessageItem[] | undefined | null): void {
    const prev = this.state.queuedMessagesByTask;
    const next = !items?.length ? omitKey(prev, taskId) : { ...prev, [taskId]: items };
    if (next !== prev) this.setState({ queuedMessagesByTask: next }, SKIP);
  }

  currentDraftProjectDir(): string | null {
    return this.state.activeTaskId || this.state.switchingTask ? null : this.state.draftConfig.projectDir;
  }

  forgetSeatHandles(taskId: TaskId) {
    delete this.seatHandlesByTask[taskId];
  }

  recordSeatHandles(taskId: TaskId, seats: Pick<Seat, 'id' | 'handle'>[], missingOnly = false): void {
    const next = { ...(this.seatHandlesByTask[taskId] ?? {}) };
    for (const s of seats) if (!missingOnly || next[s.id] === undefined) next[s.id] = s.handle;
    this.seatHandlesByTask[taskId] = next;
  }

  seatHandle(taskId: TaskId, seatId: string): string | undefined {
    return this.seatHandlesByTask[taskId]?.[seatId];
  }

  // ---- Precondition guards (throw; callers must run inside an async boundary) ----

  requireClient(): KernelClient {
    if (!this.state.client) throw new Error('当前未连接内核，请稍后重试');
    return this.state.client;
  }

  requireActiveTask(): { c: KernelClient; tid: TaskId } {
    if (!this.state.client || !this.state.activeTaskId) throw new Error(TASK_NOT_CONNECTED_ERR);
    return { c: this.state.client, tid: this.state.activeTaskId };
  }

  requireTaskClient(taskId: TaskId): KernelClient {
    if (!this.state.client || this.state.activeTaskId !== taskId) throw new Error(TASK_NOT_CONNECTED_ERR);
    return this.state.client;
  }

  resolveProjectDir(explicitDir?: AbsPath): AbsPath {
    const dir = explicitDir ?? this.state.activeProjectDir;
    if (!dir?.trim()) throw new Error('当前无活动工作区，请先选择项目目录');
    return dir;
  }

  // ---- Derivations ----

  private computeRightPanelOpen(s: SwarmState): boolean {
    if (s.centerTab !== 'chat') return false;
    const manual = this.manualRightPanelByTask.get(s.activeTaskId ?? DRAFT_PANEL_KEY);
    if (manual !== undefined) return manual;
    return Boolean(
      s.snapshot?.task.id === s.activeTaskId && s.snapshot?.seats.some((seat) => seat.role === 'member' && seat.lifecycle === 'active'),
    );
  }

  private computeScopedExperience(activeProjectDir: AbsPath | null, client: KernelClient | null): WorkspaceExperienceState {
    const normKey = normalizeWorkspacePath(activeProjectDir);
    if (!normKey) return EMPTY_EXPERIENCE_STATE;
    return this.rawExpState.workspaceKey === normKey
      ? this.rawExpState
      : { ...EMPTY_EXPERIENCE_STATE, workspaceKey: normKey, loading: Boolean(client && this.bootstrapGen > 0) };
  }
}

function computeActiveProjectDir(s: SwarmState): AbsPath | null {
  if (s.snapshot?.task.id === s.activeTaskId) return s.snapshot.task.projectDir;
  return s.activeTaskId ? (s.tasks.find((t) => t.id === s.activeTaskId)?.projectDir ?? null) : s.draftConfig.projectDir;
}
