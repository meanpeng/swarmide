import {
  CONTRACT_VERSION,
  type AbsPath, type AgentMessagePayload, type ApprovalRequest, type BackendKind, type BoardEvent,
  type ExperienceEntry, type ExperienceListParams, type ExperienceListResult, type ExperienceUpdatedEvent,
  type FieldRecord, type KernelClient, type MentionCandidate, type ModelRef, type NormEvent, type RpcEvents,
  type Seat, type SeatId, type TalentCandidate, type TalentProfileListResult, type TalentUpdatedEvent,
  type TaskId, type TaskSnapshot, type TaskSummary,
} from '@swarmide/shared';
import type { ActiveTurnSnapshot } from '../components/timeline/types';
import { createKernelConnection } from '../kernel/clientFactory';
import { EMPTY_EXPERIENCE_STATE, matchesActiveWorkspace, normalizeWorkspacePath, type WorkspaceExperienceState } from './experienceHelper';
import { EMPTY_LIVE_STREAMS, applyNormEventToTaskStreams, applySegmentFlushToTaskStreams, replayTaskStreamsFromSnapshot } from './streamState';
import type { SwarmActions, SwarmContextValue, SwarmState } from './swarmTypes';
import {
  DEFAULT_TIMELINE_ACTIVITY_MODE, EMPTY_MENTIONS, EMPTY_QUEUED_MESSAGES, NOTICE_AUTO_DISMISS_MS,
  applyApprovalToPending, applyBoardEventToSnapshot, applyCapturedDiffEvent, applySeatUpdateToCandidates,
  deriveCandidatesFromSeats, findSeatsNeedingResetBackfill, foldBufferedSnapshotEvents, isContextResetEvent,
  loadDraftConfig, loadTimelineActivityModes, mergeBoardEvents, omitKey, removeQueuedMessageFromMap,
  saveDraftConfig, saveTimelineActivityModes, seedModelListsFromTalent, taskTodoCount,
  upsertQueuedMessageInMap, upsertQuotaSnapshot, upsertSeat, upsertSession, upsertWorktree,
  type BufferedEvent, type DraftTaskConfig, type NoticeBanner,
} from './taskState';

export type StreamBatchMode = 'raf' | 'sync';
interface NoticeTimer { timer: ReturnType<typeof setTimeout> | null; remainingMs: number; startedAt: number | null; }

const DRAFT_PANEL_KEY = '__draft__';
const MAX_NOTICES = 4;
const COALESCE_NORM_TYPES = new Set<NormEvent['type']>(['text_delta', 'thought_delta', 'tool_update']);
const BACKENDS: BackendKind[] = ['claude-code', 'codex', 'antigravity'];
const TASK_NOT_CONNECTED_ERR = '当前任务未连接内核，请重试';
const SKIP = { skipEffects: true } as const;
const EMPTY_ACTIVE_TASK_PATCH: Partial<SwarmState> = {
  snapshot: null, boardEvents: [], contextResetEvents: [], mentionCandidates: [],
  focusSeatId: null, drawerSeatId: null, inspectedTool: null,
};

const errorMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

export const isSameModelRef = (a: ModelRef, b: ModelRef): boolean =>
  a.backend === b.backend && a.modelId === b.modelId && (a.effort ?? null) === (b.effort ?? null);

function defaultBatchMode(): StreamBatchMode {
  const isTest = (typeof process !== 'undefined' && Boolean(process.env?.VITEST))
    || (typeof import.meta !== 'undefined' && (import.meta as { env?: { MODE?: string } }).env?.MODE === 'test');
  return isTest ? 'sync' : 'raf';
}

class EventRing<E> {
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

export class SwarmStore {
  private state: SwarmState;
  private contextCache: SwarmContextValue | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly injectedClient?: KernelClient;
  private readonly batchMode: StreamBatchMode;

  private ownedDispose: (() => void) | null = null;
  private unsubClientEvents: (() => void) | null = null;
  private unsubDesktopStatus: (() => void) | null = null;
  private connectionGen = 0;
  private bootstrapGen = 0;
  private disposed = false;

  private readonly manualRightPanelByTask = new Map<string, boolean>();
  private readonly inFlightBuffers = new Set<BufferedEvent[]>();
  private readonly decidedApprovalIds = new Set<string>();
  private readonly seatVersionByTask = new Map<string, number>();
  private readonly inFlightDecisions = new Map<string, Promise<void>>();
  private readonly noticeTimers = new Map<number, NoticeTimer>();
  private noticeCounter = 1;
  private fileOpenNonce = 0;
  private resetBackfillSeq = 0;
  private idleRosterTimer: ReturnType<typeof setTimeout> | null = null;
  private idleRosterReqSeq = 0;

  private workspaceMentionsVersion = 0;
  private workspaceMentions: { projectDir: string; candidates: MentionCandidate[] } | null = null;
  private lastDraftProjectDir: string | null = null;
  private lastDraftClient: KernelClient | null = null;
  private backfilledResetsByTask: Record<string, BoardEvent[]> = {};
  private globalApprovalsByTask: Record<string, ApprovalRequest[]> = {};
  private seatHandlesByTask: Record<string, Record<string, string>> = {};

  private rawExpState: WorkspaceExperienceState = EMPTY_EXPERIENCE_STATE;
  private canonicalExpDir: AbsPath | null = null;
  private lastLoadedExpKey: string | null = null;
  private lastSyncedExpKey: string | null = null;
  private lastSyncedExpClient: KernelClient | null = null;
  private lastSyncedExpBootstrapGen = 0;
  private expRequestSeq = 0;
  private readonly expEvents = new EventRing<ExperienceUpdatedEvent>(50);

  private talentListSeq = 0;
  private fieldRecordsSeq = 0;
  private talentProfilesSeq = 0;
  private readonly talentEvents = new EventRing<TalentUpdatedEvent>(30);
  private inFlightTalentRefresh: Promise<void> | null = null;

  private pendingDeltas: { taskId: TaskId; seatId: SeatId; event: NormEvent }[] = [];
  private rafHandle: number | ReturnType<typeof setTimeout> | null = null;
  private rafIsTimeout = false;

  readonly actions: SwarmActions;

  constructor(opts: { injectedClient?: KernelClient; batchMode?: StreamBatchMode } = {}) {
    this.injectedClient = opts.injectedClient;
    this.batchMode = opts.batchMode ?? defaultBatchMode();
    const draftConfig = loadDraftConfig();
    this.state = {
      client: opts.injectedClient ?? null, runtimeInfo: null, connectionError: null, loading: true, switchingTask: false,
      primaryNav: 'task', centerTab: 'chat', timelineActivityMode: DEFAULT_TIMELINE_ACTIVITY_MODE,
      timelineActivityModeByTask: loadTimelineActivityModes(), rightPanelOpen: false, searchOpen: false, paletteOpen: false, fileOpenRequest: null,
      draftConfig, approvalTrayOpen: false, capabilities: [], modelLists: [], quotas: [], talent: [], fieldRecords: [], talentProfiles: null,
      tasks: [], activeTaskId: null, snapshot: null, boardEvents: [], contextResetEvents: [],
      mentionCandidates: [], draftMentionCandidates: EMPTY_MENTIONS,
      liveStreams: EMPTY_LIVE_STREAMS, liveStreamsByTask: {},
      queuedMessages: EMPTY_QUEUED_MESSAGES, queuedMessagesByTask: {},
      inspectedTool: null, capturedDiffsByTask: {}, allPendingApprovals: [], globalPendingCount: 0,
      notices: [], pendingSeatModels: {}, focusSeatId: null, drawerSeatId: null, highlightedSeq: null, deliveryFocus: null,
      activeProjectDir: draftConfig.projectDir, experienceChangeSeq: 0,
      experienceEntries: EMPTY_EXPERIENCE_STATE.entries, experienceMirrorDir: EMPTY_EXPERIENCE_STATE.mirrorDir,
      experienceSeatHandles: EMPTY_EXPERIENCE_STATE.seatHandles, experienceOverThreshold: EMPTY_EXPERIENCE_STATE.overThreshold,
      experienceLoading: EMPTY_EXPERIENCE_STATE.loading, experienceError: EMPTY_EXPERIENCE_STATE.error,
    };
    this.actions = this.createActions();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getState = (): SwarmState => this.state;
  getContextValue = (): SwarmContextValue => (this.contextCache ??= { ...this.state, ...this.actions });

  start(): void {
    this.disposed = false;
    const desktopApi = typeof window !== 'undefined' ? window.swarmDesktop : undefined;
    if (desktopApi && !this.injectedClient) {
      this.unsubDesktopStatus = desktopApi.onKernelStatus((info) => {
        if (!info.kernelReady || info.kernelError) {
          this.connectionGen++;
          this.teardownClient();
          this.setState({ runtimeInfo: info, client: null, loading: false, connectionError: info.kernelError ?? 'Tutti 内核连接已断开，请点击重试连接。' });
        } else {
          this.setState({ runtimeInfo: info });
        }
      });
    }
    void this.connect();
  }

  dispose(): void {
    this.disposed = true;
    this.connectionGen++;
    this.cancelScheduledFlush();
    this.pendingDeltas = [];
    this.unsubDesktopStatus?.();
    this.unsubDesktopStatus = null;
    this.teardownClient();
    for (const entry of this.noticeTimers.values()) if (entry.timer) clearTimeout(entry.timer);
    this.noticeTimers.clear();
  }

  private teardownClient(): void {
    if (this.idleRosterTimer) { clearTimeout(this.idleRosterTimer); this.idleRosterTimer = null; }
    this.unsubClientEvents?.();
    this.unsubClientEvents = null;
    this.ownedDispose?.();
    this.ownedDispose = null;
    this.inFlightTalentRefresh = null;
  }

  private emit(): void {
    this.contextCache = null;
    for (const l of this.listeners) l();
  }

  private setState(patch: Partial<SwarmState>, opts?: { skipEffects?: boolean; deferEmit?: boolean }): void {
    if (this.disposed) return;
    const prev = this.state;
    const next: SwarmState = { ...prev, ...patch };
    const tid = next.activeTaskId;
    const taskChanged = tid !== prev.activeTaskId;

    if (taskChanged || next.snapshot !== prev.snapshot || next.tasks !== prev.tasks || next.draftConfig !== prev.draftConfig) {
      next.activeProjectDir = this.computeActiveProjectDir(next);
    }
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

    if (!(Object.keys(next) as (keyof SwarmState)[]).some((k) => !Object.is(prev[k], next[k]))) return;

    this.state = next;
    if (opts?.deferEmit) queueMicrotask(() => { if (!this.disposed) this.emit(); });
    else this.emit();

    if (!opts?.skipEffects) {
      this.maybeSyncDraftMentions(draftDir);
      this.maybeSyncExperienceWorkspace();
    }
  }

  private async withEventBuffer<T>(fn: (buffer: BufferedEvent[]) => Promise<T>): Promise<T> {
    const buffer: BufferedEvent[] = [];
    this.inFlightBuffers.add(buffer);
    try { return await fn(buffer); } finally { this.inFlightBuffers.delete(buffer); }
  }

  private scheduleIdleRosterRefresh(c: KernelClient, taskId: TaskId): void {
    if (this.idleRosterTimer) clearTimeout(this.idleRosterTimer);
    this.idleRosterTimer = setTimeout(() => {
      this.idleRosterTimer = null;
      if (this.disposed || this.state.client !== c || this.state.activeTaskId !== taskId) return;
      const reqSeq = ++this.idleRosterReqSeq;
      void c.call('task/get', { taskId }).then((snap) => {
        if (reqSeq !== this.idleRosterReqSeq || this.state.client !== c) return;
        this.patchActiveSnap(taskId, (s) => ({ ...s, idleRosterSeatIds: snap.idleRosterSeatIds ?? [] }), false);
      }, () => {});
    }, 120);
  }

  private eventTouchesIdleRosterSeat(event: BoardEvent): boolean {
    const ids = this.state.snapshot?.task.id === event.taskId ? this.state.snapshot.idleRosterSeatIds : undefined;
    if (!ids?.length) return false;
    const payloadText = event.payload ? JSON.stringify(event.payload) : '';
    return ids.some((id) => (event.from.kind === 'seat' && event.from.seatId === id) || event.to.includes(id) || payloadText.includes(id));
  }

  private patchActiveSnap(taskId: TaskId, updater: (snap: TaskSnapshot) => TaskSnapshot, skipEffects = true): void {
    if (taskId === this.state.activeTaskId && this.state.snapshot?.task.id === taskId) {
      this.setState({ snapshot: updater(this.state.snapshot) }, { skipEffects });
    }
  }

  private computeActiveProjectDir(s: SwarmState): AbsPath | null {
    if (s.snapshot?.task.id === s.activeTaskId) return s.snapshot.task.projectDir;
    return s.activeTaskId ? s.tasks.find((t) => t.id === s.activeTaskId)?.projectDir ?? null : s.draftConfig.projectDir;
  }

  private computeRightPanelOpen(s: SwarmState): boolean {
    if (s.centerTab !== 'chat') return false;
    const manual = this.manualRightPanelByTask.get(s.activeTaskId ?? DRAFT_PANEL_KEY);
    if (manual !== undefined) return manual;
    return Boolean(s.snapshot?.task.id === s.activeTaskId && s.snapshot?.seats.some((seat) => seat.role === 'member' && seat.lifecycle === 'active'));
  }

  private computeScopedExperience(activeProjectDir: AbsPath | null, client: KernelClient | null): WorkspaceExperienceState {
    const normKey = normalizeWorkspacePath(activeProjectDir);
    if (!normKey) return EMPTY_EXPERIENCE_STATE;
    return this.rawExpState.workspaceKey === normKey
      ? this.rawExpState
      : { ...EMPTY_EXPERIENCE_STATE, workspaceKey: normKey, loading: Boolean(client && this.bootstrapGen > 0) };
  }

  private recomputeContextResets(boardEvents: BoardEvent[], activeTaskId: TaskId | null): BoardEvent[] {
    const live = boardEvents.filter(isContextResetEvent);
    const backfilled = activeTaskId ? this.backfilledResetsByTask[activeTaskId] ?? [] : [];
    return !backfilled.length ? live : !live.length ? backfilled : mergeBoardEvents(backfilled, live);
  }

  private recomputeAllPendingApprovals(): ApprovalRequest[] {
    const combined: ApprovalRequest[] = [];
    for (const list of Object.values(this.globalApprovalsByTask)) {
      for (const item of list) if (item.state === 'pending' && !this.decidedApprovalIds.has(item.id)) combined.push(item);
    }
    return combined.sort((a, b) => b.createdAt - a.createdAt);
  }

  private recordApprovalDecision(approval: ApprovalRequest): void {
    if (approval.state !== 'pending') this.decidedApprovalIds.add(approval.id);
    this.globalApprovalsByTask = {
      ...this.globalApprovalsByTask,
      [approval.taskId]: applyApprovalToPending(this.globalApprovalsByTask[approval.taskId] ?? [], approval),
    };
  }

  // ---- High-frequency stream batching --------------------------------------------------------

  private cancelScheduledFlush(): void {
    if (this.rafHandle === null) return;
    if (this.rafIsTimeout) clearTimeout(this.rafHandle as ReturnType<typeof setTimeout>);
    else if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.rafHandle as number);
    this.rafHandle = null;
  }

  private drainPendingStreams(): SwarmState['liveStreamsByTask'] {
    this.cancelScheduledFlush();
    if (!this.pendingDeltas.length) return this.state.liveStreamsByTask;
    const batch = this.pendingDeltas;
    this.pendingDeltas = [];
    let next = this.state.liveStreamsByTask;
    for (const item of batch) next = applyNormEventToTaskStreams(next, item.taskId, item.seatId, item.event);
    return next;
  }

  flushPendingStreams = (): void => {
    const next = this.drainPendingStreams();
    if (next !== this.state.liveStreamsByTask) this.setState({ liveStreamsByTask: next }, SKIP);
  };

  private scheduleStreamFlush(): void {
    if (this.rafHandle !== null) return;
    const run = () => { this.rafHandle = null; this.flushPendingStreams(); };
    this.rafIsTimeout = typeof requestAnimationFrame !== 'function';
    this.rafHandle = this.rafIsTimeout ? setTimeout(run, 16) : requestAnimationFrame(run);
  }

  private applyEngineEvent(taskId: TaskId, seatId: SeatId, event: NormEvent): void {
    if (this.batchMode === 'raf' && COALESCE_NORM_TYPES.has(event.type)) {
      this.pendingDeltas.push({ taskId, seatId, event });
      this.scheduleStreamFlush();
      return;
    }
    const patch: Partial<SwarmState> = { liveStreamsByTask: applyNormEventToTaskStreams(this.drainPendingStreams(), taskId, seatId, event) };
    if (event.type === 'diff') patch.capturedDiffsByTask = applyCapturedDiffEvent(this.state.capturedDiffsByTask, taskId, seatId, event);
    this.setState(patch, SKIP);
  }

  private applySegmentFlush(event: BoardEvent): void {
    if (event.kind === 'agent_message' && event.from.kind === 'seat' && (event.payload as AgentMessagePayload | null | undefined)?.segment) {
      this.setState({ liveStreamsByTask: applySegmentFlushToTaskStreams(this.drainPendingStreams(), event) }, SKIP);
    }
  }

  private replayActiveTurns(taskId: TaskId, activeTurns: ActiveTurnSnapshot[], postSnapBuffer: BufferedEvent[]): void {
    const base = this.drainPendingStreams();
    const rebuilt = replayTaskStreamsFromSnapshot(taskId, activeTurns, postSnapBuffer);
    const next = Object.keys(rebuilt).length === 0 ? omitKey(base, taskId) : { ...base, [taskId]: rebuilt };
    if (next !== this.state.liveStreamsByTask) this.setState({ liveStreamsByTask: next }, SKIP);
  }

  // ---- Connection & Kernel Event Subscriptions -----------------------------------------------

  private async refreshModels(c: KernelClient, backend: BackendKind, gen: number): Promise<boolean> {
    const lists = await c.call('models/list', { backend }).catch(() => []);
    if (this.connectionGen !== gen) return false;
    const incoming = lists.find((l) => l.backend === backend);
    if (!incoming) return false;
    const prev = this.state.modelLists;
    if (!(prev.find((l) => l.backend === backend)?.models.length && incoming.error)) {
      this.setState({ modelLists: [...prev.filter((l) => l.backend !== backend), incoming] }, SKIP);
    }
    return incoming.models.length > 0;
  }

  private bindClientSubscriptions(c: KernelClient, gen: number): void {
    this.unsubClientEvents?.();
    let agyCatalogRefreshed = false;

    const onBuf = <K extends BufferedEvent['kind']>(kind: K, fn: (payload: RpcEvents[K]) => void) =>
      c.on(kind, (payload, eventSeq) => {
        const entry = { eventSeq, kind, ...payload } as BufferedEvent;
        for (const buf of this.inFlightBuffers) buf.push(entry);
        fn(payload);
      });

    const handleBoardEvent = (event: BoardEvent) => {
      if (event.taskId !== this.state.activeTaskId) return;
      const nextBoard = mergeBoardEvents(this.state.boardEvents.filter((e) => e.taskId === event.taskId), [event]);
      const nextSnap = this.state.snapshot?.task.id === event.taskId ? applyBoardEventToSnapshot(this.state.snapshot, event) : this.state.snapshot;
      this.setState({ boardEvents: nextBoard, contextResetEvents: this.recomputeContextResets(nextBoard, this.state.activeTaskId), snapshot: nextSnap });
      if (event.kind === 'gate') void this.actions.refreshTaskList();
      if (this.eventTouchesIdleRosterSeat(event)) this.scheduleIdleRosterRefresh(c, event.taskId);
      if (event.kind === 'handoff' || event.kind === 'review_request' || event.kind === 'review_verdict') {
        void c.call('task/get', { taskId: event.taskId }).then((fresh) => {
          if (this.state.client === c) this.patchActiveSnap(event.taskId, (s) => ({ ...s, seatAssignments: fresh.seatAssignments }));
        }).catch(() => {});
      }
    };

    const unsubs = [
      onBuf('task/updated', ({ task }) => {
        void this.actions.refreshTaskList();
        this.patchActiveSnap(task.id, (s) => ({ ...s, task }), false);
      }),
      onBuf('seat/updated', ({ seat }) => {
        this.recordSeatHandles(seat.taskId, [seat]);
        const nextVer = (this.seatVersionByTask.get(seat.taskId) ?? 0) + 1;
        this.seatVersionByTask.set(seat.taskId, nextVer);
        void this.actions.refreshTaskList();

        const staged = this.state.pendingSeatModels[seat.id];
        if (staged && (seat.lifecycle === 'dismissed' || isSameModelRef(seat.model, staged))) {
          this.setState({ pendingSeatModels: omitKey(this.state.pendingSeatModels, seat.id) }, SKIP);
        }
        if (seat.taskId === this.state.activeTaskId) {
          const patch: Partial<SwarmState> = { mentionCandidates: applySeatUpdateToCandidates(this.state.mentionCandidates, seat) };
          if (this.state.snapshot?.task.id === seat.taskId) patch.snapshot = { ...this.state.snapshot, seats: upsertSeat(this.state.snapshot.seats, seat) };
          if (seat.lifecycle === 'dismissed' && this.state.focusSeatId === seat.id) patch.focusSeatId = null;
          this.setState(patch);
          this.scheduleIdleRosterRefresh(c, seat.taskId);
          void c.call('composer/mentionCandidates', { taskId: seat.taskId }).then((cands) => {
            if (this.state.activeTaskId === seat.taskId && this.state.client === c && this.seatVersionByTask.get(seat.taskId) === nextVer) {
              this.setState({ mentionCandidates: cands.filter((cand) => cand.taskId === seat.taskId) }, SKIP);
            }
          });
        }
        const draftDir = this.currentDraftProjectDir();
        if (seat.role === 'member' && draftDir) this.fetchDraftMentions(c, draftDir, false);
      }),
      onBuf('session/updated', ({ session }) => {
        this.patchActiveSnap(session.taskId, (s) => ({ ...s, sessions: upsertSession(s.sessions, session) }));
        if (session.taskId === this.state.activeTaskId) this.scheduleIdleRosterRefresh(c, session.taskId);
      }),
      onBuf('board/updated', ({ event }) => handleBoardEvent(event)),
      onBuf('board/appended', ({ event }) => { handleBoardEvent(event); this.applySegmentFlush(event); }),
      onBuf('approval/updated', ({ approval }) => {
        this.recordApprovalDecision(approval);
        const patch: Partial<SwarmState> = { allPendingApprovals: this.recomputeAllPendingApprovals() };
        if (approval.taskId === this.state.activeTaskId && this.state.snapshot?.task.id === approval.taskId) {
          patch.snapshot = { ...this.state.snapshot, pendingApprovals: applyApprovalToPending(this.state.snapshot.pendingApprovals, approval) };
        }
        this.setState(patch, SKIP);
        void this.actions.refreshTaskList();
      }),
      onBuf('worktree/updated', ({ worktree }) => this.patchActiveSnap(worktree.taskId, (s) => ({ ...s, worktrees: upsertWorktree(s.worktrees, worktree) }))),
      onBuf('queue/updated', ({ taskId, queue }) => this.actions.hydrateQueuedMessages(taskId, queue)),
      onBuf('engine/event', ({ taskId, seatId, event }) => {
        if (!agyCatalogRefreshed && event.type === 'session_ready' && event.backend === 'antigravity') {
          agyCatalogRefreshed = true;
          void this.refreshModels(c, 'antigravity', gen).then((ok) => { agyCatalogRefreshed = ok; });
        }
        this.applyEngineEvent(taskId, seatId, event);
      }),
      c.on('quota/updated', ({ snapshot: q }) => this.setState({ quotas: upsertQuotaSnapshot(this.state.quotas, q) }, SKIP)),
      c.on('kernel/notice', ({ level, message, taskId }) => this.actions.pushNotice(level, message, taskId)),
      c.on('experience/updated', (ev) => {
        this.setState({ experienceChangeSeq: this.state.experienceChangeSeq + 1 }, SKIP);
        const currentDir = this.state.activeProjectDir;
        if (!currentDir || !matchesActiveWorkspace(ev.projectDir, currentDir, this.canonicalExpDir)) return;
        this.expEvents.push(ev);
        void this.fetchActiveExperiences(c, currentDir, undefined, false);
      }),
      c.on('talent/updated', (ev) => {
        this.talentEvents.push(ev);
        void this.triggerTalentRefresh(c, gen);
      }),
    ];
    this.unsubClientEvents = () => { for (const unsub of unsubs) unsub(); };
  }

  private async connect(): Promise<void> {
    const gen = ++this.connectionGen;
    this.teardownClient();
    const bindAndBootstrap = async (client: KernelClient, extra: Partial<SwarmState>) => {
      this.setState({ ...extra, client });
      this.bindClientSubscriptions(client, gen);
      await this.bootstrapClient(client, gen);
    };
    if (this.injectedClient) {
      await bindAndBootstrap(this.injectedClient, { loading: true, connectionError: null });
      return;
    }

    this.setState({ loading: true, connectionError: null });
    const resolved = await createKernelConnection({
      onEventGap: () => {
        void this.actions.refreshActiveSnapshot();
        void this.actions.refreshTaskList();
        void this.actions.refreshExperiences();
        if (this.state.client) void this.triggerTalentRefresh(this.state.client);
      },
    });
    if (this.connectionGen !== gen) { resolved.dispose?.(); return; }
    this.ownedDispose = resolved.dispose;
    if (!resolved.client || resolved.error) {
      this.setState({ runtimeInfo: resolved.runtimeInfo, client: null, connectionError: resolved.error ?? '未能连接 Tutti 内核', loading: false });
      return;
    }
    await bindAndBootstrap(resolved.client, { runtimeInfo: resolved.runtimeInfo });
  }

  private nextTalentSeqs() { return [++this.talentListSeq, ++this.fieldRecordsSeq, ++this.talentProfilesSeq] as const; }

  private applyTalentSlices(
    patch: Partial<SwarmState>,
    [tSeq, rSeq, pSeq]: readonly [number, number, number],
    talent?: TalentCandidate[],
    fieldRecords?: FieldRecord[],
    talentProfiles?: TalentProfileListResult | null,
  ): void {
    if (talent !== undefined && this.talentListSeq === tSeq) patch.talent = talent;
    if (fieldRecords !== undefined && this.fieldRecordsSeq === rSeq) patch.fieldRecords = fieldRecords;
    if (talentProfiles !== undefined && this.talentProfilesSeq === pSeq) patch.talentProfiles = talentProfiles;
  }

  private async bootstrapClient(c: KernelClient, gen: number): Promise<void> {
    this.decidedApprovalIds.clear();
    this.bootstrapGen = 0;
    this.setState({ loading: true, connectionError: null });
    try {
      const hello = await c.call('kernel/hello', { uiVersion: '0.1.0', contractVersion: CONTRACT_VERSION });
      if (this.connectionGen !== gen) return;
      if (hello.contractVersion !== CONTRACT_VERSION) {
        this.setState({ connectionError: `前后端契约版本不一致：UI=${CONTRACT_VERSION}，Kernel=${hello.contractVersion}。请重新构建工作区。`, loading: false });
        return;
      }
      this.setState({ capabilities: hello.backends }, SKIP);

      const seqs = this.nextTalentSeqs();
      const [taskList, talentList, fieldRecords, talentProfiles] = await Promise.all([
        c.call('task/list', { includeArchived: false }),
        c.call('talent/list', {}),
        c.call('fieldRecord/list', {}).catch(() => []),
        c.call('talent/profiles', {}).catch(() => null),
      ]);
      if (this.connectionGen !== gen) return;

      const bootstrapPatch: Partial<SwarmState> = {
        tasks: taskList,
        modelLists: this.state.modelLists.length ? this.state.modelLists : seedModelListsFromTalent(talentList),
      };
      this.applyTalentSlices(bootstrapPatch, seqs, talentList, fieldRecords, talentProfiles);
      this.setState(bootstrapPatch);
      void this.hydrateBackgroundApprovals(c, taskList);

      if (taskList[0]) {
        this.setState({ activeTaskId: taskList[0].id });
        await this.loadTaskBundle(c, taskList[0].id);
      }
      if (this.connectionGen !== gen) return;

      this.bootstrapGen++;
      this.maybeSyncExperienceWorkspace();

      void Promise.allSettled(BACKENDS.map((b) => this.refreshModels(c, b, gen))).then(() => {
        if (this.connectionGen !== gen) return;
        const seq = ++this.talentListSeq;
        void c.call('talent/list', {}).then((talent) => {
          if (this.connectionGen === gen && this.talentListSeq === seq) this.setState({ talent }, SKIP);
        }).catch(() => {});
      });
      for (const b of BACKENDS) {
        void c.call('quota/refresh', { backend: b }).then((snaps) => {
          if (this.connectionGen !== gen) return;
          const incoming = snaps.filter((q) => q.backend === b);
          if (incoming.length) this.setState({ quotas: [...this.state.quotas.filter((q) => q.backend !== b), ...incoming] }, SKIP);
        }).catch(() => {});
      }
    } catch (err) {
      if (this.connectionGen === gen) this.setState({ connectionError: errorMsg(err) });
    } finally {
      if (this.connectionGen === gen) this.setState({ loading: false });
    }
  }

  // ---- Task, Draft Mentions & Approval Hydration ---------------------------------------------

  private recordSeatHandles(taskId: TaskId, seats: Seat[]): void {
    const next = { ...(this.seatHandlesByTask[taskId] ?? {}) };
    for (const s of seats) next[s.id] = s.handle;
    this.seatHandlesByTask[taskId] = next;
  }

  private filterUndecidedPending(list: ApprovalRequest[]): ApprovalRequest[] {
    return list.filter((a) => a.state === 'pending' && !this.decidedApprovalIds.has(a.id));
  }

  private currentDraftProjectDir(): string | null {
    return this.state.activeTaskId || this.state.switchingTask ? null : this.state.draftConfig.projectDir;
  }

  private maybeSyncDraftMentions(draftDir: string | null): void {
    const client = this.state.client;
    if (draftDir === this.lastDraftProjectDir && client === this.lastDraftClient) return;
    const clientChanged = client !== this.lastDraftClient;
    this.lastDraftProjectDir = draftDir;
    this.lastDraftClient = client;
    if (clientChanged && this.workspaceMentions) { this.workspaceMentions = null; this.setState({}, SKIP); }
    if (client && draftDir) this.fetchDraftMentions(client, draftDir, true);
  }

  private fetchDraftMentions(c: KernelClient, projectDir: string, clearOnError: boolean): void {
    const reqVersion = ++this.workspaceMentionsVersion;
    void c.call('composer/workspaceMentionCandidates', { projectDir }).then(
      (candidates) => {
        if (this.state.client !== c || this.currentDraftProjectDir() !== projectDir || this.workspaceMentionsVersion !== reqVersion) return;
        this.workspaceMentions = { projectDir, candidates };
        this.setState({}, SKIP);
      },
      () => {
        if (!clearOnError || this.state.client !== c || this.workspaceMentionsVersion !== reqVersion) return;
        this.workspaceMentions = null;
        this.setState({}, SKIP);
      },
    );
  }

  private async hydrateBackgroundApprovals(c: KernelClient, taskSummaries: TaskSummary[]): Promise<void> {
    let cleared = false;
    for (const t of taskSummaries) {
      if (t.pendingApprovals === 0 && this.globalApprovalsByTask[t.id]?.length) {
        this.globalApprovalsByTask = { ...this.globalApprovalsByTask, [t.id]: [] };
        cleared = true;
      }
    }
    if (cleared) this.setState({ allPendingApprovals: this.recomputeAllPendingApprovals() }, SKIP);
    const pendingTasks = taskSummaries.filter((t) => t.pendingApprovals > 0);
    if (!pendingTasks.length) return;

    await Promise.all(pendingTasks.map((t) => this.withEventBuffer(async (buffer) => {
      try {
        const snap = await c.call('task/get', { taskId: t.id });
        if (this.state.client !== c) return;
        this.recordSeatHandles(t.id, snap.seats);
        const bgAsOf = typeof snap.asOfEventSeq === 'number' ? snap.asOfEventSeq : null;
        let pending = [...snap.pendingApprovals];
        for (const item of buffer) {
          if ((bgAsOf === null || item.eventSeq > bgAsOf) && item.kind === 'approval/updated' && item.approval.taskId === t.id) {
            pending = applyApprovalToPending(pending, item.approval);
          }
        }
        this.globalApprovalsByTask = { ...this.globalApprovalsByTask, [t.id]: this.filterUndecidedPending(pending) };
        this.setState({ allPendingApprovals: this.recomputeAllPendingApprovals() }, SKIP);
      } catch { /* ignore transient failure */ }
    })));
  }

  private async loadTaskBundle(c: KernelClient, taskId: TaskId): Promise<void> {
    await this.withEventBuffer(async (buffer) => {
      const [snapRes, eventsRes, candidatesRes] = await Promise.all([
        c.call('task/get', { taskId }),
        c.call('board/page', { taskId, limit: 200 }),
        c.call('composer/mentionCandidates', { taskId }),
      ]);
      if (this.state.activeTaskId !== taskId || this.state.client !== c) return;

      const asOf = typeof snapRes.asOfEventSeq === 'number' ? snapRes.asOfEventSeq : null;
      const postSnapBuffer = (asOf !== null ? buffer.filter((item) => item.eventSeq > asOf) : buffer)
        .slice().sort((a, b) => a.eventSeq - b.eventSeq);

      const { mergedSnap, mergedEvents, seatTouchedDuringFetch, mergedQueue } =
        foldBufferedSnapshotEvents(taskId, snapRes, eventsRes, postSnapBuffer);
      mergedSnap.pendingApprovals = this.filterUndecidedPending(mergedSnap.pendingApprovals);

      const activeMemberIds = new Set(mergedSnap.seats.filter((s) => s.taskId === taskId && s.role === 'member' && s.lifecycle === 'active').map((s) => s.id));
      const mentionCandidates = seatTouchedDuringFetch
        ? deriveCandidatesFromSeats(taskId, mergedSnap.seats)
        : candidatesRes.filter((cand) => cand.taskId === taskId && activeMemberIds.has(cand.seatId));

      this.recordSeatHandles(taskId, mergedSnap.seats);
      this.globalApprovalsByTask = { ...this.globalApprovalsByTask, [taskId]: mergedSnap.pendingApprovals };
      const boardEvents = mergeBoardEvents(this.state.boardEvents.filter((e) => e.taskId === taskId), mergedEvents);

      this.setState({
        snapshot: mergedSnap, boardEvents, mentionCandidates,
        contextResetEvents: this.recomputeContextResets(boardEvents, taskId),
        allPendingApprovals: this.recomputeAllPendingApprovals(),
      });
      if (Array.isArray(snapRes.activeTurns)) this.replayActiveTurns(taskId, snapRes.activeTurns, postSnapBuffer);
      if (mergedQueue !== undefined) this.actions.hydrateQueuedMessages(taskId, mergedQueue);

      await this.backfillContextResets(c, taskId, mergedSnap, mergedEvents);
      if (this.state.activeTaskId === taskId && this.state.client === c) this.setState({ switchingTask: false });
    });
  }

  private async backfillContextResets(c: KernelClient, taskId: TaskId, mergedSnap: TaskSnapshot, mergedEvents: BoardEvent[]): Promise<void> {
    const target = findSeatsNeedingResetBackfill(mergedSnap, mergedEvents);
    if (!target) return;
    const backfillSeq = ++this.resetBackfillSeq;
    const foundResets: BoardEvent[] = [];
    const resolved = new Set<SeatId>();
    let cursorSeq = target.oldestSeq;
    const valid = () => this.state.activeTaskId === taskId && this.state.client === c && this.resetBackfillSeq === backfillSeq;
    try {
      for (let i = 0; i < 20 && valid(); i++) {
        const page = await c.call('board/page', { taskId, beforeSeq: cursorSeq, limit: 200 });
        if (!valid() || !page.length) break;
        let oldest = page[0]!;
        for (const ev of page) {
          if (ev.seq < oldest.seq) oldest = ev;
          if (isContextResetEvent(ev)) {
            foundResets.push(ev);
            const sid = (ev.payload as { seatId?: unknown } | null)?.seatId;
            if (typeof sid === 'string' && target.seatIds.has(sid as SeatId)) resolved.add(sid as SeatId);
          }
        }
        if (resolved.size >= target.seatIds.size || oldest.seq <= 1 || oldest.seq >= cursorSeq || oldest.createdAt < target.minCreatedAt) break;
        cursorSeq = oldest.seq;
      }
      if (foundResets.length && valid()) {
        this.backfilledResetsByTask = { ...this.backfilledResetsByTask, [taskId]: mergeBoardEvents(this.backfilledResetsByTask[taskId] ?? [], foundResets) };
        this.setState({ contextResetEvents: this.recomputeContextResets(this.state.boardEvents, taskId) }, SKIP);
      }
    } catch { /* non-fatal */ }
  }

  // ---- Workspace-Private Experience & Talent Sync --------------------------------------------

  private maybeSyncExperienceWorkspace(): void {
    const dir = this.state.activeProjectDir;
    const normKey = normalizeWorkspacePath(dir);
    const c = this.state.client;
    if (normKey === this.lastSyncedExpKey && c === this.lastSyncedExpClient && this.bootstrapGen === this.lastSyncedExpBootstrapGen) return;
    this.lastSyncedExpKey = normKey;
    this.lastSyncedExpClient = c;
    this.lastSyncedExpBootstrapGen = this.bootstrapGen;

    const resetRaw = () => {
      this.lastLoadedExpKey = null;
      this.rawExpState = EMPTY_EXPERIENCE_STATE;
      this.setState({}, SKIP);
    };
    if (!normKey || !dir) {
      this.expRequestSeq++;
      this.canonicalExpDir = null;
      resetRaw();
      return;
    }
    const switching = this.lastLoadedExpKey !== normKey;
    if (switching) {
      this.expRequestSeq++;
      this.canonicalExpDir = null;
    }
    if (!c || this.bootstrapGen === 0) {
      if (switching) resetRaw();
      return;
    }
    void this.fetchActiveExperiences(c, dir, undefined, switching);
  }

  private async fetchActiveExperiences(
    c: KernelClient, requestProjectDir: AbsPath, filterOverrides: Omit<ExperienceListParams, 'projectDir'> | undefined, resetBeforeLoad: boolean,
  ): Promise<ExperienceListResult | null> {
    const boundKey = normalizeWorkspacePath(this.state.activeProjectDir);
    if (!boundKey || !normalizeWorkspacePath(requestProjectDir)) return null;
    const reqSeq = ++this.expRequestSeq;
    const isStale = () => this.expRequestSeq !== reqSeq || this.state.client !== c || normalizeWorkspacePath(this.state.activeProjectDir) !== boundKey;

    this.rawExpState = resetBeforeLoad || this.rawExpState.workspaceKey !== boundKey
      ? { ...EMPTY_EXPERIENCE_STATE, workspaceKey: boundKey, loading: true }
      : { ...this.rawExpState, loading: true, error: null };
    this.setState({}, SKIP);

    try {
      const res = await c.call('experience/list', { status: 'all', ...filterOverrides, projectDir: requestProjectDir });
      if (isStale()) return null;
      this.canonicalExpDir = res.projectDir;
      this.lastLoadedExpKey = boundKey;
      this.rawExpState = {
        workspaceKey: boundKey, canonicalKey: normalizeWorkspacePath(res.projectDir),
        entries: res.entries, mirrorDir: res.mirrorDir, seatHandles: res.seatHandles,
        overThreshold: res.overThreshold, loading: false, error: null,
      };
      this.setState({}, SKIP);
      return res;
    } catch (err) {
      if (isStale()) return null;
      this.rawExpState = {
        ...(this.rawExpState.workspaceKey === boundKey ? this.rawExpState : { ...EMPTY_EXPERIENCE_STATE, workspaceKey: boundKey }),
        loading: false, error: errorMsg(err),
      };
      this.setState({}, SKIP);
      return null;
    }
  }

  private requireClient(): KernelClient {
    if (!this.state.client) throw new Error('当前未连接内核，请稍后重试');
    return this.state.client;
  }

  private requireActiveTask(): { c: KernelClient; tid: TaskId } {
    if (!this.state.client || !this.state.activeTaskId) throw new Error(TASK_NOT_CONNECTED_ERR);
    return { c: this.state.client, tid: this.state.activeTaskId };
  }

  private requireTaskClient(taskId: TaskId): KernelClient {
    if (!this.state.client || this.state.activeTaskId !== taskId) throw new Error(TASK_NOT_CONNECTED_ERR);
    return this.state.client;
  }

  private resolveProjectDir(explicitDir?: AbsPath): AbsPath {
    const dir = explicitDir ?? this.state.activeProjectDir;
    if (!dir?.trim()) throw new Error('当前无活动工作区，请先选择项目目录');
    return dir;
  }

  private async runExpMutation<T>(
    fn: (c: KernelClient) => Promise<T>,
    matchesEvent: (ev: ExperienceUpdatedEvent, result: T) => boolean,
    shouldFallback: (result: T) => boolean,
  ): Promise<T> {
    const c = this.requireClient();
    const beforeSeq = this.expEvents.seq;
    const result = await fn(c);
    if (!this.expEvents.hasSince(beforeSeq, (ev) => matchesEvent(ev, result)) && shouldFallback(result) && this.state.activeProjectDir && this.state.client === c) {
      void this.fetchActiveExperiences(c, this.state.activeProjectDir, undefined, false);
    }
    return result;
  }

  private triggerTalentRefresh(c: KernelClient, gen = this.connectionGen): Promise<void> {
    const run = this.refreshTalentBundle(c, gen).finally(() => {
      if (this.inFlightTalentRefresh === run) this.inFlightTalentRefresh = null;
    });
    this.inFlightTalentRefresh = run;
    return run;
  }

  private async refreshTalentBundle(c: KernelClient, gen: number): Promise<void> {
    const seqs = this.nextTalentSeqs();
    const [talentRes, recordsRes, profilesRes] = await Promise.allSettled([
      c.call('talent/list', {}), c.call('fieldRecord/list', {}), c.call('talent/profiles', {}),
    ]);
    if (this.disposed || this.connectionGen !== gen || this.state.client !== c) return;
    const patch: Partial<SwarmState> = {};
    this.applyTalentSlices(
      patch, seqs,
      talentRes.status === 'fulfilled' ? talentRes.value : undefined,
      recordsRes.status === 'fulfilled' ? recordsRes.value : undefined,
      profilesRes.status === 'fulfilled' ? profilesRes.value : undefined,
    );
    if (Object.keys(patch).length) this.setState(patch, SKIP);
  }

  private async runTalentMutation<T>(
    fn: (c: KernelClient) => Promise<T>,
    matchesEvent: (ev: TalentUpdatedEvent, result: T) => boolean,
    shouldRefresh: (result: T) => boolean = () => true,
  ): Promise<T> {
    const c = this.requireClient();
    const gen = this.connectionGen;
    const beforeSeq = this.talentEvents.seq;
    const result = await fn(c);
    if (this.disposed || this.connectionGen !== gen || this.state.client !== c || !shouldRefresh(result)) return result;
    if (this.talentEvents.hasSince(beforeSeq, (ev) => matchesEvent(ev, result))) {
      if (this.inFlightTalentRefresh) await this.inFlightTalentRefresh;
    } else {
      await this.triggerTalentRefresh(c, gen);
    }
    return result;
  }

  // ---- Notices -------------------------------------------------------------------------------

  private clearNoticeTimer(id: number): void {
    const entry = this.noticeTimers.get(id);
    if (entry?.timer) clearTimeout(entry.timer);
    this.noticeTimers.delete(id);
  }

  private scheduleNoticeAutoDismiss(id: number, durationMs: number): void {
    this.clearNoticeTimer(id);
    const safeMs = Math.max(200, durationMs);
    const timer = setTimeout(() => {
      this.noticeTimers.delete(id);
      this.setState({ notices: this.state.notices.filter((n) => n.id !== id) }, SKIP);
    }, safeMs);
    this.noticeTimers.set(id, { timer, remainingMs: safeMs, startedAt: Date.now() });
  }

  // ---- Stable Actions ------------------------------------------------------------------------

  private createActions(): SwarmActions {
    const withActiveTask = async (fn: (c: KernelClient, tid: TaskId) => Promise<void>) => {
      if (this.state.client && this.state.activeTaskId) await fn(this.state.client, this.state.activeTaskId);
    };
    const refreshBoth = async (onlyIfTaskId?: TaskId) => {
      if (!onlyIfTaskId || this.state.activeTaskId === onlyIfTaskId) await actions.refreshActiveSnapshot();
      await actions.refreshTaskList();
    };
    const runQueueCall = async <T,>(taskId: TaskId, errPrefix: string, fallback: T, fn: (c: KernelClient) => Promise<T>): Promise<T> => {
      if (!this.state.client) return fallback;
      try { return await fn(this.state.client); }
      catch (err) { actions.pushNotice('error', `${errPrefix}：${errorMsg(err)}`, taskId); return fallback; }
    };
    const runGateDecision = (key: string, taskId: TaskId, call: (c: KernelClient) => Promise<unknown>): Promise<void> => {
      const existing = this.inFlightDecisions.get(key);
      if (existing) return existing;
      const c = this.state.client;
      if (!c) return Promise.reject(new Error(TASK_NOT_CONNECTED_ERR));
      const run = (async () => {
        try {
          await call(c);
          await refreshBoth(taskId);
        } finally {
          this.inFlightDecisions.delete(key);
        }
      })();
      this.inFlightDecisions.set(key, run);
      return run;
    };
    const matchesActiveExpDir = (dir: AbsPath) => matchesActiveWorkspace(dir, this.state.activeProjectDir, this.canonicalExpDir);
    const expEntryMut = (reasons: ExperienceUpdatedEvent['reason'][], fn: (c: KernelClient) => Promise<ExperienceEntry>) =>
      this.runExpMutation(fn, (ev, e) => reasons.includes(ev.reason) && ev.entryId === e.id, (e) => matchesActiveExpDir(e.projectDir));
    const talentMut = <T,>(
      reason: TalentUpdatedEvent['reason'],
      fn: (c: KernelClient) => Promise<T>,
      keysOf?: (res: T) => (string | null | undefined)[],
      shouldRefresh?: (res: T) => boolean,
    ) => this.runTalentMutation(
      fn,
      (ev, res) => ev.reason === reason && (!keysOf || keysOf(res).every((k) => !k || ev.profileKeys.includes(k))),
      shouldRefresh,
    );

    const actions: SwarmActions = {
      retryConnection: async () => {
        if (typeof window !== 'undefined' && window.swarmDesktop) await window.swarmDesktop.retryKernel();
        await this.connect();
      },
      setPrimaryNav: (primaryNav) => this.setState({ primaryNav }),
      setCenterTab: (centerTab) => this.setState({ centerTab }),
      setTimelineActivityMode: (mode, targetTaskId) => {
        const tid = targetTaskId ?? this.state.activeTaskId;
        if (!tid || this.state.timelineActivityModeByTask[tid] === mode) return;
        const next = { ...this.state.timelineActivityModeByTask, [tid]: mode };
        saveTimelineActivityModes(next);
        this.setState({ timelineActivityModeByTask: next }, SKIP);
      },
      setRightPanelOpen: (next) => {
        if (this.state.centerTab === 'chat') this.manualRightPanelByTask.set(this.state.activeTaskId ?? DRAFT_PANEL_KEY, next);
        this.setState({ rightPanelOpen: next }, SKIP);
      },
      setSearchOpen: (searchOpen) => this.setState(searchOpen ? { searchOpen, paletteOpen: false } : { searchOpen }, SKIP),
      setPaletteOpen: (paletteOpen) => this.setState(paletteOpen ? { paletteOpen, searchOpen: false } : { paletteOpen }, SKIP),
      requestOpenFile: (req) => this.setState({ primaryNav: 'task', centerTab: 'files', searchOpen: false, paletteOpen: false, fileOpenRequest: { ...req, nonce: ++this.fileOpenNonce } }),
      clearFileOpenRequest: () => this.setState({ fileOpenRequest: null }, SKIP),
      updateDraftConfig: (patch) => {
        const prev = this.state.draftConfig;
        const next: DraftTaskConfig = { ...prev, ...patch, model: patch.model ? { ...patch.model } : prev.model };
        saveDraftConfig(next);
        this.setState({ draftConfig: next });
      },
      startDraftTask: (presetProjectDir) => {
        let draftConfig = this.state.draftConfig;
        const dir = presetProjectDir !== undefined ? presetProjectDir : this.state.snapshot?.task.id === this.state.activeTaskId ? this.state.snapshot.task.projectDir : undefined;
        if (dir !== undefined) { draftConfig = { ...draftConfig, projectDir: dir }; saveDraftConfig(draftConfig); }
        this.setState({ ...EMPTY_ACTIVE_TASK_PATCH, draftConfig, activeTaskId: null, switchingTask: false, primaryNav: 'task', centerTab: 'chat' });
      },
      setApprovalTrayOpen: (approvalTrayOpen) => this.setState({ approvalTrayOpen }, SKIP),
      upsertQueuedMessage: (taskId, item) =>
        this.setState({ queuedMessagesByTask: upsertQueuedMessageInMap(this.state.queuedMessagesByTask, taskId, item) }, SKIP),
      updateQueuedMessage: (taskId, queueId, text, mentions, attachments) =>
        runQueueCall(taskId, '更新排队消息失败', null, async (c) => {
          const res = await c.call('queue/update', { taskId, queueId, text, mentions, attachments });
          if (res.ok) actions.upsertQueuedMessage(taskId, res.item);
          return res;
        }),
      removeQueuedMessage: (taskId, queueId) =>
        runQueueCall(taskId, '删除排队消息失败', false, async (c) => {
          const res = await c.call('queue/remove', { taskId, queueId });
          this.setState({ queuedMessagesByTask: removeQueuedMessageFromMap(this.state.queuedMessagesByTask, taskId, queueId) }, SKIP);
          return res.removed;
        }),
      sendQueuedMessageNow: (taskId, queueId, strategy) =>
        runQueueCall(taskId, '提前发送失败', null, async (c) => {
          const res = await c.call('queue/sendNow', { taskId, queueId, strategy });
          if (res.outcome === 'dispatched' || res.outcome === 'steered') {
            this.setState({ queuedMessagesByTask: removeQueuedMessageFromMap(this.state.queuedMessagesByTask, taskId, queueId) }, SKIP);
          } else if (res.outcome === 'interrupting' || res.outcome === 'pending') {
            actions.upsertQueuedMessage(taskId, res.item);
          }
          return res;
        }),
      hydrateQueuedMessages: (taskId, items) => {
        const prev = this.state.queuedMessagesByTask;
        const next = !items?.length ? omitKey(prev, taskId) : { ...prev, [taskId]: items };
        if (next !== prev) this.setState({ queuedMessagesByTask: next }, SKIP);
      },
      setInspectedTool: (inspectedTool) => this.setState({ inspectedTool }, SKIP),
      getSeatHandle: (taskId, seatId) =>
        (this.state.snapshot?.task.id === taskId ? this.state.snapshot.seats.find((s) => s.id === seatId)?.handle : undefined) ??
        this.seatHandlesByTask[taskId]?.[seatId] ?? seatId,
      getTaskTitle: (taskId) =>
        (this.state.snapshot?.task.id === taskId ? this.state.snapshot.task.title : this.state.tasks.find((t) => t.id === taskId)?.title) ?? taskId,
      dismissNotice: (id) => { this.clearNoticeTimer(id); this.setState({ notices: this.state.notices.filter((n) => n.id !== id) }, SKIP); },
      pauseNoticeDismiss: (id) => {
        const entry = this.noticeTimers.get(id);
        if (!entry?.timer || entry.startedAt === null) return;
        clearTimeout(entry.timer);
        this.noticeTimers.set(id, { timer: null, remainingMs: Math.max(400, entry.remainingMs - (Date.now() - entry.startedAt)), startedAt: null });
      },
      resumeNoticeDismiss: (id) => {
        const entry = this.noticeTimers.get(id);
        if (entry && entry.timer === null) this.scheduleNoticeAutoDismiss(id, entry.remainingMs);
      },
      pushNotice: (level, message, taskId = null) => {
        const durationMs = NOTICE_AUTO_DISMISS_MS[level], msg = message.trim();
        if (!msg) return;
        const prev = this.state.notices;
        const dupIdx = prev.findIndex((n) => n.level === level && n.message === msg && n.taskId === taskId);
        if (dupIdx >= 0) {
          const existing = prev[dupIdx]!;
          const merged: NoticeBanner = { ...existing, count: (existing.count ?? 1) + 1, createdAt: Date.now() };
          const paused = this.noticeTimers.get(existing.id)?.startedAt === null;
          this.setState({ notices: paused ? prev.map((n) => (n.id === existing.id ? merged : n)) : [...prev.slice(0, dupIdx), ...prev.slice(dupIdx + 1), merged] }, SKIP);
          if (!paused) this.scheduleNoticeAutoDismiss(existing.id, durationMs);
          return;
        }
        const id = this.noticeCounter++;
        const appended: NoticeBanner[] = [...prev, { id, level, message: msg, taskId, count: 1, createdAt: Date.now() }];
        if (appended.length > MAX_NOTICES) for (const ev of appended.slice(0, appended.length - MAX_NOTICES)) this.clearNoticeTimer(ev.id);
        this.setState({ notices: appended.slice(-MAX_NOTICES) }, SKIP);
        this.scheduleNoticeAutoDismiss(id, durationMs);
      },
      setFocusSeatId: (focusSeatId) => this.setState({ focusSeatId }, SKIP),
      setDrawerSeatId: (drawerSeatId) => this.setState({ drawerSeatId }, SKIP),
      jumpToSeq: async (taskId, seq, targetTab = 'board') => {
        if (this.state.activeTaskId !== taskId) await actions.selectTask(taskId);
        else this.setState({ primaryNav: 'task' });
        this.setState({ centerTab: targetTab });
        if (seq !== null) {
          this.setState({ highlightedSeq: seq }, SKIP);
          setTimeout(() => document.getElementById(`board-seq-${seq}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 80);
          setTimeout(() => { if (this.state.highlightedSeq === seq) this.setState({ highlightedSeq: null }, SKIP); }, 1800);
        }
      },
      openDelivery: (assignmentId) => {
        if (!this.state.activeTaskId) return;
        this.setState({ primaryNav: 'task', centerTab: 'diff', deliveryFocus: { taskId: this.state.activeTaskId, assignmentId, nonce: (this.state.deliveryFocus?.nonce ?? 0) + 1 } });
      },
      clearDeliveryFocus: () => this.setState({ deliveryFocus: null }, SKIP),
      selectTask: async (taskId) => {
        const c = this.state.client;
        if (!c) return;
        this.setState(
          this.state.activeTaskId !== taskId
            ? { ...EMPTY_ACTIVE_TASK_PATCH, activeTaskId: taskId, primaryNav: 'task', switchingTask: true }
            : { activeTaskId: taskId, primaryNav: 'task' },
        );
        await this.loadTaskBundle(c, taskId);
      },
      refreshTaskList: async () => {
        const c = this.state.client;
        if (!c) return;
        const list = await c.call('task/list', { includeArchived: false });
        if (this.state.client !== c) return;
        this.setState({ tasks: list });
        void this.hydrateBackgroundApprovals(c, list);
      },
      refreshActiveSnapshot: () => withActiveTask((c, tid) => this.loadTaskBundle(c, tid)),
      createTask: async (opts) => {
        const c = this.state.client;
        if (!c) return null;
        const snap = await c.call('task/create', opts);
        const draftConfig: DraftTaskConfig = { projectDir: opts.projectDir, model: { ...opts.lead }, permission: opts.permission };
        saveDraftConfig(draftConfig);
        await actions.refreshTaskList();
        this.recordSeatHandles(snap.task.id, snap.seats);
        this.setState({
          ...EMPTY_ACTIVE_TASK_PATCH, draftConfig, activeTaskId: snap.task.id, snapshot: snap,
          mentionCandidates: deriveCandidatesFromSeats(snap.task.id, snap.seats),
          switchingTask: false, primaryNav: 'task', centerTab: 'chat',
        }, { deferEmit: true });
        return snap;
      },
      renameTask: async (taskId, title) => {
        if (!this.state.client) return;
        await this.state.client.call('task/rename', { taskId, title });
        await actions.refreshTaskList();
      },
      archiveTask: async (taskId) => {
        const c = this.state.client;
        if (!c) return;
        await c.call('task/archive', { taskId });
        const updated = await c.call('task/list', { includeArchived: false });
        delete this.globalApprovalsByTask[taskId];
        delete this.backfilledResetsByTask[taskId];
        const nextModes = omitKey(this.state.timelineActivityModeByTask, taskId);
        if (nextModes !== this.state.timelineActivityModeByTask) saveTimelineActivityModes(nextModes);
        this.setState({
          tasks: updated,
          queuedMessagesByTask: omitKey(this.state.queuedMessagesByTask, taskId),
          liveStreamsByTask: omitKey(this.drainPendingStreams(), taskId),
          timelineActivityModeByTask: nextModes,
          allPendingApprovals: this.recomputeAllPendingApprovals(),
        });
        if (this.state.activeTaskId === taskId) {
          if (updated[0]) { this.setState({ drawerSeatId: null, inspectedTool: null }, SKIP); await actions.selectTask(updated[0].id); }
          else this.setState({ ...EMPTY_ACTIVE_TASK_PATCH, activeTaskId: null });
        }
      },
      decideStaffing: async (taskId, proposalSeq, decision, rows) => {
        const c = this.state.client;
        if (!c || this.state.activeTaskId !== taskId) return;
        await c.call('staffing/decide', { taskId, proposalSeq, decision, rows });
        await this.loadTaskBundle(c, taskId);
        await actions.refreshTaskList();
      },
      respondApproval: async (approvalId, decision) => {
        const c = this.state.client;
        if (!c) return;
        const payload = decision === 'deny'
          ? { decision: 'deny' as const, message: '用户拒绝了此操作' }
          : { decision: 'allow' as const, scope: decision === 'allow_session' ? ('session' as const) : ('once' as const) };
        const updated = await c.call('approval/respond', { approvalId, decision: payload });
        this.recordApprovalDecision(updated);
        this.setState({ allPendingApprovals: this.recomputeAllPendingApprovals() }, SKIP);
        await refreshBoth(updated.taskId);
      },
      respondApprovalBatch: async (approvalIds) => {
        const c = this.state.client;
        if (!c || !approvalIds.length) return [];
        const { results } = await c.call('approval/respondBatch', { approvalIds, decision: { decision: 'allow', scope: 'once' } });
        for (const r of results) if (r.ok && r.approval) this.recordApprovalDecision(r.approval);
        this.setState({ allPendingApprovals: this.recomputeAllPendingApprovals() }, SKIP);
        await refreshBoth();
        return results;
      },
      answerAskUser: async (taskId, gateSeq, answer, selectedOption) => {
        await this.requireTaskClient(taskId).call('gate/answerAskUser', Array.isArray(answer) ? { taskId, gateSeq, answers: answer } : { taskId, gateSeq, answer, selectedOption });
      },
      pauseAskUserTimeout: async (taskId, gateSeq) => { await this.requireTaskClient(taskId).call('gate/pauseAskUserTimeout', { taskId, gateSeq }); },
      cancelAskUser: async (taskId, gateSeq) => { await this.requireTaskClient(taskId).call('gate/cancelAskUser', { taskId, gateSeq }); },
      decideReviewEscalation: (taskId, gateSeq, decision) =>
        runGateDecision(`esc:${taskId}:${gateSeq}:${decision}`, taskId, (c) => c.call('review/decideEscalation', { taskId, gateSeq, decision })),
      waitForQuotaReset: (taskId, gateSeq) =>
        runGateDecision(`quota:${taskId}:${gateSeq}:wait`, taskId, (c) => c.call('gate/decideQuotaBlocked', { taskId, gateSeq, decision: 'wait' })),
      retrySeat: async (taskId, seatId) => { await this.requireTaskClient(taskId).call('seat/retry', { taskId, seatId }); },
      renameSeat: async (seatId, handle) => {
        const { c, tid } = this.requireActiveTask();
        const res = await c.call('seat/rename', { taskId: tid, seatId, handle });
        this.setState({ mentionCandidates: applySeatUpdateToCandidates(this.state.mentionCandidates, res.seat) }, SKIP);
        await refreshBoth();
        return { migratedExperiences: res.migratedExperiences };
      },
      dismissSeat: (seatId, discardUnmergedWork) =>
        withActiveTask(async (c, tid) => {
          const dismissed = await c.call('seat/dismiss', { taskId: tid, seatId, discardUnmergedWork });
          this.setState({ mentionCandidates: applySeatUpdateToCandidates(this.state.mentionCandidates, dismissed) }, SKIP);
          await refreshBoth();
        }),
      clearIdleSeats: async (seatIds) => {
        const { c, tid } = this.requireActiveTask();
        const result = await c.call('seat/clearIdleRoster', { taskId: tid, seatIds: [...seatIds] });
        this.setState({ mentionCandidates: result.removed.reduce(applySeatUpdateToCandidates, this.state.mentionCandidates) }, SKIP);
        if (this.state.activeTaskId === tid) await refreshBoth();
        return result;
      },
      stageSeatModel: (seatId, model) => {
        const seat = this.state.snapshot?.seats.find((s) => s.id === seatId);
        this.setState({
          pendingSeatModels: seat && isSameModelRef(seat.model, model)
            ? omitKey(this.state.pendingSeatModels, seatId)
            : { ...this.state.pendingSeatModels, [seatId]: { ...model } },
        });
      },
      setSeatModel: (seatId, model) =>
        withActiveTask(async (c, tid) => {
          await c.call('seat/setModel', { taskId: tid, seatId, model });
          const nextPending = omitKey(this.state.pendingSeatModels, seatId);
          if (nextPending !== this.state.pendingSeatModels) this.setState({ pendingSeatModels: nextPending }, SKIP);
          await actions.refreshActiveSnapshot();
        }),
      setSeatPermission: (seatId, permission, confirmFullAccess) =>
        withActiveTask(async (c, tid) => { await c.call('seat/setPermission', { taskId: tid, seatId, permission, confirmFullAccess }); await actions.refreshActiveSnapshot(); }),
      interruptSeat: (seatId) => withActiveTask(async (c, tid) => { await c.call('session/interrupt', { taskId: tid, seatId }); }),
      compactSeat: (seatId) =>
        withActiveTask(async (c, tid) => {
          const res = await c.call('session/compact', { taskId: tid, seatId });
          actions.pushNotice('info', res.mode === 'native' ? '已触发原生上下文压缩' : '已触发摘要接力压缩', tid);
          await actions.refreshActiveSnapshot();
        }),
      resetSeatSession: (seatId) => withActiveTask(async (c, tid) => { await c.call('session/reset', { taskId: tid, seatId }); await actions.refreshActiveSnapshot(); }),
      refreshQuotas: async () => { if (this.state.client) this.setState({ quotas: await this.state.client.call('quota/refresh', {}) }, SKIP); },
      confirmFieldRecord: async (id, summary) => {
        if (!this.state.client) return;
        const updated = await this.state.client.call('fieldRecord/confirm', { id, edits: { summary } });
        const prev = this.state.fieldRecords;
        this.setState({ fieldRecords: prev.some((r) => r.id === updated.id) ? prev.map((r) => (r.id === updated.id ? updated : r)) : [updated, ...prev] }, SKIP);
        await actions.refreshActiveSnapshot();
        actions.pushNotice('info', '实测记录已确认写入人才库', this.state.activeTaskId);
      },
      refreshTalentProfiles: async () => {
        const c = this.state.client;
        if (!c) return null;
        const gen = this.connectionGen;
        const pSeq = ++this.talentProfilesSeq;
        const res = await c.call('talent/profiles', {});
        if (!this.disposed && this.connectionGen === gen && this.state.client === c && this.talentProfilesSeq === pSeq) {
          this.setState({ talentProfiles: res }, SKIP);
        }
        return res;
      },
      getTalentProfile: async (profileKey) => this.requireClient().call('talent/profile', { profileKey }),
      decideFieldRecordBatch: (params) => talentMut('records', (c) => c.call('fieldRecord/decideBatch', params), (r) => r.confirmed.map((x) => x.profileKey), (r) => r.confirmed.length > 0),
      revokeFieldRecords: (params) => talentMut('records', (c) => c.call('fieldRecord/revoke', params), (r) => r.affectedProfiles, (r) => r.revoked.length > 0),
      createUserFieldRecord: (params) => talentMut('records', (c) => c.call('fieldRecord/userCreate', params), (r) => [r.profileKey]),
      decideProfileProposal: (params) => talentMut('claims', (c) => c.call('talent/decideProfileProposal', params), (r) => [r.profileKey], (r) => r.decision === 'approve'),
      rollbackProfileRevision: (profileKey, rev) => talentMut('claims', (c) => c.call('talent/rollbackProfileRevision', { profileKey, rev }), (r) => [r.profileKey]),
      resolveTalentMirrorConflict: (strategy) => talentMut('mirror', (c) => c.call('talent/resolveMirrorConflict', { strategy })),
      refreshExperiences: async (params) => {
        const c = this.state.client;
        const targetDir = params?.projectDir ?? this.state.activeProjectDir;
        if (!c || !targetDir || !normalizeWorkspacePath(targetDir)) return null;
        const { projectDir: explicitDir, ...rest } = params ?? {};
        return explicitDir && !matchesActiveExpDir(explicitDir)
          ? c.call('experience/list', { status: 'all', ...rest, projectDir: targetDir })
          : this.fetchActiveExperiences(c, targetDir, rest, false);
      },
      listExperiences: async (params) => {
        const { projectDir: _ignored, ...rest } = params ?? {};
        return this.requireClient().call('experience/list', { status: 'all', ...rest, projectDir: this.resolveProjectDir(params?.projectDir) });
      },
      getExperience: async (id) => this.requireClient().call('experience/get', { id }),
      createExperience: (params) => expEntryMut(['created'], (c) => c.call('experience/create', { ...params, projectDir: this.resolveProjectDir(params.projectDir) })),
      updateExperience: (id, patch) => expEntryMut(['updated'], (c) => c.call('experience/update', { id, patch })),
      setExperiencePinned: (id, pinned) => expEntryMut(['updated'], (c) => c.call('experience/setPinned', { id, pinned })),
      setExperienceStatus: (id, status) => expEntryMut(['expired', 'restored', 'updated'], (c) => c.call('experience/setStatus', { id, status })),
      promoteExperience: (id) => expEntryMut(['promoted'], (c) => c.call('experience/promote', { id })),
      deleteExperience: (id) => this.runExpMutation((c) => c.call('experience/delete', { id }), (ev) => ev.reason === 'deleted' && ev.entryId === id, () => true),
      undoExperience: (taskId, seq) => this.runExpMutation((c) => c.call('experience/undo', { taskId, seq }), (ev, r) => ev.reason === 'undo' && ev.entryId === r.entryId, (r) => r.undone && r.action !== 'already_undone'),
      cleanupExperiences: (params) => this.runExpMutation(
        (c) => c.call('experience/cleanup', { ...params, projectDir: this.resolveProjectDir(params?.projectDir) }),
        (ev) => ev.reason === 'cleanup',
        (r) => !r.dryRun && (r.mergedCount > 0 || r.prunedExpiredCount > 0) && matchesActiveExpDir(r.projectDir),
      ),
      exportExperiences: async (params) => this.requireClient().call('experience/export', { ...params, projectDir: this.resolveProjectDir(params?.projectDir) }),
    };
    return actions;
  }
}
