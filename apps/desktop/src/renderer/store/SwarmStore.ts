import {
  CONTRACT_VERSION,
  type AbsPath, type AgentMessagePayload, type ApprovalBatchItem, type ApprovalId, type ApprovalRequest,
  type AssignmentId, type BackendKind, type BoardEvent, type BoardSeq, type CommandParams, type CommandResult,
  type CreatedTaskSnapshot, type ExperienceCleanupResult, type ExperienceEntry, type ExperienceExportResult,
  type ExperienceId, type ExperienceListParams, type ExperienceListResult, type ExperienceStatus, type ExperienceUndoResult,
  type ExperienceUpdatePatch, type ExperienceUpdatedEvent, type FieldRecord, type FieldRecordBatchDecisionResult,
  type FieldRecordId, type FieldRecordRevokeResult, type KernelClient, type MentionCandidate, type ModelProfileDetail,
  type ModelRef, type NormEvent, type PermissionProfile, type ProfileProposalDecisionResult, type ProfileRollbackResult,
  type QueueSendNowResult, type ReviewEscalationDecision, type RosterMirrorResolveResult, type Seat, type SeatId,
  type StaffingRow, type TalentProfileListResult, type TalentUpdatedEvent, type TaskId, type TaskSnapshot, type TaskSummary,
} from '@swarmide/shared';
import type { ActiveTurnSnapshot } from '../components/timeline/types';
import { createKernelConnection } from '../kernel/clientFactory';
import {
  EMPTY_EXPERIENCE_STATE, matchesActiveWorkspace, normalizeWorkspacePath,
  type ExperienceCleanupInput, type ExperienceCreateInput, type ExperienceExportInput,
  type ExperienceListQueryParams, type WorkspaceExperienceState,
} from './experienceHelper';
import {
  EMPTY_LIVE_STREAMS, applyNormEventToTaskStreams, applySegmentFlushToTaskStreams, replayTaskStreamsFromSnapshot,
} from './streamState';
import type { SwarmActions, SwarmContextValue, SwarmState } from './swarmTypes';
import {
  DEFAULT_TIMELINE_ACTIVITY_MODE, EMPTY_MENTIONS, EMPTY_QUEUED_MESSAGES, NOTICE_AUTO_DISMISS_MS,
  applyApprovalToPending, applyBoardEventToSnapshot, applyCapturedDiffEvent, applySeatUpdateToCandidates,
  deriveCandidatesFromSeats, findSeatsNeedingResetBackfill, foldBufferedSnapshotEvents, isContextResetEvent,
  loadDraftConfig, loadTimelineActivityModes, mergeBoardEvents, removeQueuedMessageFromMap,
  saveDraftConfig, saveTimelineActivityModes, seedModelListsFromTalent, taskTodoCount,
  upsertQueuedMessageInMap, upsertQuotaSnapshot, upsertSeat, upsertSession, upsertWorktree,
  type BufferedEvent, type CenterTab, type DraftTaskConfig, type NoticeBanner, type PrimaryNav, type TimelineActivityMode,
} from './taskState';

export type StreamBatchMode = 'raf' | 'sync';
interface NoticeTimer { timer: ReturnType<typeof setTimeout> | null; remainingMs: number; startedAt: number | null; }

const DRAFT_PANEL_KEY = '__draft__';

const MAX_NOTICES = 4;
const MAX_RECENT_EXP_EVENTS = 50;
const MAX_RECENT_TALENT_EVENTS = 30;
const COALESCE_NORM_TYPES = new Set<NormEvent['type']>(['text_delta', 'thought_delta', 'tool_update']);
const BACKENDS: BackendKind[] = ['claude-code', 'codex', 'antigravity'];

export function isSameModelRef(a: ModelRef, b: ModelRef): boolean {
  return a.backend === b.backend && a.modelId === b.modelId && (a.effort ?? null) === (b.effort ?? null);
}

const EMPTY_ACTIVE_TASK_PATCH: Partial<SwarmState> = {
  snapshot: null, boardEvents: [], contextResetEvents: [], mentionCandidates: [],
  focusSeatId: null, drawerSeatId: null, inspectedTool: null,
};

function defaultBatchMode(): StreamBatchMode {
  const isTest =
    (typeof process !== 'undefined' && Boolean(process.env?.VITEST)) ||
    (typeof import.meta !== 'undefined' && (import.meta as { env?: { MODE?: string } }).env?.MODE === 'test');
  return isTest ? 'sync' : 'raf';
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
  private resetBackfillSeq = 0;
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
  private expEventSeq = 0;
  private readonly recentExpEvents: { seq: number; ev: ExperienceUpdatedEvent }[] = [];

  private talentListSeq = 0;
  private fieldRecordsSeq = 0;
  private talentProfilesSeq = 0;
  private talentEventSeq = 0;
  private readonly recentTalentEvents: { seq: number; ev: TalentUpdatedEvent }[] = [];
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

  /** 单调递增：请求被消费清空后下一次仍是新 id，面板据此区分每一次点击。 */
  private fileOpenNonce = 0;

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
    this.inFlightTalentRefresh = null;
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

    if (next.activeTaskId !== prev.activeTaskId || next.snapshot !== prev.snapshot || next.tasks !== prev.tasks || next.draftConfig !== prev.draftConfig) {
      next.activeProjectDir = this.computeActiveProjectDir(next);
    }
    if (next.activeTaskId !== prev.activeTaskId || next.liveStreamsByTask !== prev.liveStreamsByTask) {
      next.liveStreams = next.activeTaskId ? next.liveStreamsByTask[next.activeTaskId] ?? EMPTY_LIVE_STREAMS : EMPTY_LIVE_STREAMS;
    }
    if (next.activeTaskId !== prev.activeTaskId || next.timelineActivityModeByTask !== prev.timelineActivityModeByTask) {
      next.timelineActivityMode = next.activeTaskId ? next.timelineActivityModeByTask[next.activeTaskId] ?? DEFAULT_TIMELINE_ACTIVITY_MODE : DEFAULT_TIMELINE_ACTIVITY_MODE;
    }
    if (next.activeTaskId !== prev.activeTaskId || next.queuedMessagesByTask !== prev.queuedMessagesByTask) {
      next.queuedMessages = next.activeTaskId ? next.queuedMessagesByTask[next.activeTaskId] ?? EMPTY_QUEUED_MESSAGES : EMPTY_QUEUED_MESSAGES;
    }
    if (next.tasks !== prev.tasks) {
      next.globalPendingCount = next.tasks.reduce((acc, t) => acc + taskTodoCount(t), 0);
    }
    if (!('rightPanelOpen' in patch) && (next.centerTab !== prev.centerTab || next.activeTaskId !== prev.activeTaskId || next.snapshot !== prev.snapshot)) {
      next.rightPanelOpen = this.computeRightPanelOpen(next);
    }

    const scopedExp = this.computeScopedExperience(next.activeProjectDir, next.client);
    next.experienceEntries = scopedExp.entries;
    next.experienceMirrorDir = scopedExp.mirrorDir;
    next.experienceSeatHandles = scopedExp.seatHandles;
    next.experienceOverThreshold = scopedExp.overThreshold;
    next.experienceLoading = scopedExp.loading;
    next.experienceError = scopedExp.error;

    const draftDir = next.activeTaskId || next.switchingTask ? null : next.draftConfig.projectDir;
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

  private idleRosterTimer: ReturnType<typeof setTimeout> | null = null;
  private idleRosterReqSeq = 0;

  /**
   * 闲置历史岗位名单由内核计算（task/get 的 idleRosterSeatIds），增量事件不会携带它。
   * 打开的任务里岗位或会话有变化、或看板事件引用了名单中的岗位时，合并抖动后重新向内核取一次名单，只回填这一个字段。
   */
  private scheduleIdleRosterRefresh(c: KernelClient, taskId: TaskId): void {
    if (this.idleRosterTimer) clearTimeout(this.idleRosterTimer);
    this.idleRosterTimer = setTimeout(() => {
      this.idleRosterTimer = null;
      if (this.disposed || this.state.client !== c || this.state.activeTaskId !== taskId) return;
      const reqSeq = ++this.idleRosterReqSeq;
      void c.call('task/get', { taskId }).then((snap) => {
        if (reqSeq !== this.idleRosterReqSeq || this.state.client !== c) return;
        this.patchActiveSnap(taskId, (s) => ({ ...s, idleRosterSeatIds: snap.idleRosterSeatIds ?? [] }), false);
      }, () => { /* 下次变化时重试；清理时内核还会复核 */ });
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
    if (s.activeTaskId) return s.tasks.find((t) => t.id === s.activeTaskId)?.projectDir ?? null;
    return s.draftConfig.projectDir;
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
    if (this.rawExpState.workspaceKey !== normKey) {
      return { ...EMPTY_EXPERIENCE_STATE, workspaceKey: normKey, loading: Boolean(client && this.bootstrapGen > 0) };
    }
    return this.rawExpState;
  }

  private recomputeContextResets(boardEvents: BoardEvent[], activeTaskId: TaskId | null): BoardEvent[] {
    const liveResets = boardEvents.filter(isContextResetEvent);
    const backfilled = activeTaskId ? this.backfilledResetsByTask[activeTaskId] ?? [] : [];
    return backfilled.length === 0 ? liveResets : liveResets.length === 0 ? backfilled : mergeBoardEvents(backfilled, liveResets);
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
    if (this.pendingDeltas.length === 0) return this.state.liveStreamsByTask;
    const batch = this.pendingDeltas;
    this.pendingDeltas = [];
    let next = this.state.liveStreamsByTask;
    for (const item of batch) next = applyNormEventToTaskStreams(next, item.taskId, item.seatId, item.event);
    return next;
  }

  flushPendingStreams = (): void => {
    const next = this.drainPendingStreams();
    if (next !== this.state.liveStreamsByTask) this.setState({ liveStreamsByTask: next }, { skipEffects: true });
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
    const base = this.drainPendingStreams();
    const patch: Partial<SwarmState> = { liveStreamsByTask: applyNormEventToTaskStreams(base, taskId, seatId, event) };
    if (event.type === 'diff') patch.capturedDiffsByTask = applyCapturedDiffEvent(this.state.capturedDiffsByTask, taskId, seatId, event);
    this.setState(patch, { skipEffects: true });
  }

  private applySegmentFlush(event: BoardEvent): void {
    if (event.kind !== 'agent_message' || event.from.kind !== 'seat') return;
    if (!(event.payload as AgentMessagePayload | null | undefined)?.segment) return;
    this.setState({ liveStreamsByTask: applySegmentFlushToTaskStreams(this.drainPendingStreams(), event) }, { skipEffects: true });
  }

  private replayActiveTurns(taskId: TaskId, activeTurns: ActiveTurnSnapshot[], postSnapBuffer: BufferedEvent[]): void {
    const base = this.drainPendingStreams();
    const rebuilt = replayTaskStreamsFromSnapshot(taskId, activeTurns, postSnapBuffer);
    let next = base;
    if (Object.keys(rebuilt).length === 0) {
      if (taskId in base) { next = { ...base }; delete next[taskId]; }
    } else {
      next = { ...base, [taskId]: rebuilt };
    }
    if (next !== this.state.liveStreamsByTask) this.setState({ liveStreamsByTask: next }, { skipEffects: true });
  }

  // ---- Connection & Kernel Event Subscriptions -----------------------------------------------

  private async refreshModels(c: KernelClient, backend: BackendKind, gen: number): Promise<boolean> {
    const lists = await c.call('models/list', { backend }).catch(() => []);
    if (this.connectionGen !== gen) return false;
    const incoming = lists.find((l) => l.backend === backend);
    if (!incoming) return false;
    const prev = this.state.modelLists;
    if (!(prev.find((l) => l.backend === backend)?.models.length && incoming.error)) {
      this.setState({ modelLists: [...prev.filter((l) => l.backend !== backend), incoming] }, { skipEffects: true });
    }
    return incoming.models.length > 0;
  }

  private bindClientSubscriptions(c: KernelClient, gen: number): void {
    this.unsubClientEvents?.();
    const recordBuffer = (ev: BufferedEvent) => { for (const buf of this.inFlightBuffers) buf.push(ev); };
    let agyCatalogRefreshed = false;

    const handleBoardEvent = (kind: 'board/appended' | 'board/updated', event: BoardEvent, eventSeq: number) => {
      recordBuffer({ eventSeq, kind, event });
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
      c.on('task/updated', ({ task }, eventSeq) => {
        recordBuffer({ eventSeq, kind: 'task/updated', task });
        void this.actions.refreshTaskList();
        this.patchActiveSnap(task.id, (s) => ({ ...s, task }), false);
      }),
      c.on('seat/updated', ({ seat }, eventSeq) => {
        recordBuffer({ eventSeq, kind: 'seat/updated', seat });
        this.recordSeatHandles(seat.taskId, [seat]);
        const nextVer = (this.seatVersionByTask.get(seat.taskId) ?? 0) + 1;
        this.seatVersionByTask.set(seat.taskId, nextVer);
        void this.actions.refreshTaskList();

        const staged = this.state.pendingSeatModels[seat.id];
        if (staged && (seat.lifecycle === 'dismissed' || isSameModelRef(seat.model, staged))) {
          const nextPending = { ...this.state.pendingSeatModels };
          delete nextPending[seat.id];
          this.setState({ pendingSeatModels: nextPending }, { skipEffects: true });
        }
        if (seat.taskId === this.state.activeTaskId) {
          const patch: Partial<SwarmState> = { mentionCandidates: applySeatUpdateToCandidates(this.state.mentionCandidates, seat) };
          if (this.state.snapshot?.task.id === seat.taskId) patch.snapshot = { ...this.state.snapshot, seats: upsertSeat(this.state.snapshot.seats, seat) };
          if (seat.lifecycle === 'dismissed' && this.state.focusSeatId === seat.id) patch.focusSeatId = null;
          this.setState(patch);
          this.scheduleIdleRosterRefresh(c, seat.taskId);
          void c.call('composer/mentionCandidates', { taskId: seat.taskId }).then((cands) => {
            if (this.state.activeTaskId === seat.taskId && this.state.client === c && this.seatVersionByTask.get(seat.taskId) === nextVer) {
              this.setState({ mentionCandidates: cands.filter((cand) => cand.taskId === seat.taskId) }, { skipEffects: true });
            }
          });
        }
        const draftDir = this.currentDraftProjectDir();
        if (seat.role === 'member' && draftDir) this.fetchDraftMentions(c, draftDir, false);
      }),
      c.on('session/updated', ({ session }, eventSeq) => {
        recordBuffer({ eventSeq, kind: 'session/updated', session });
        this.patchActiveSnap(session.taskId, (s) => ({ ...s, sessions: upsertSession(s.sessions, session) }));
        if (session.taskId === this.state.activeTaskId) this.scheduleIdleRosterRefresh(c, session.taskId);
      }),
      c.on('board/updated', ({ event }, eventSeq) => handleBoardEvent('board/updated', event, eventSeq)),
      c.on('board/appended', ({ event }, eventSeq) => { handleBoardEvent('board/appended', event, eventSeq); this.applySegmentFlush(event); }),
      c.on('approval/updated', ({ approval }, eventSeq) => {
        recordBuffer({ eventSeq, kind: 'approval/updated', approval });
        this.recordApprovalDecision(approval);
        const patch: Partial<SwarmState> = { allPendingApprovals: this.recomputeAllPendingApprovals() };
        if (approval.taskId === this.state.activeTaskId && this.state.snapshot?.task.id === approval.taskId) {
          patch.snapshot = { ...this.state.snapshot, pendingApprovals: applyApprovalToPending(this.state.snapshot.pendingApprovals, approval) };
        }
        this.setState(patch, { skipEffects: true });
        void this.actions.refreshTaskList();
      }),
      c.on('worktree/updated', ({ worktree }, eventSeq) => {
        recordBuffer({ eventSeq, kind: 'worktree/updated', worktree });
        this.patchActiveSnap(worktree.taskId, (s) => ({ ...s, worktrees: upsertWorktree(s.worktrees, worktree) }));
      }),
      c.on('queue/updated', ({ taskId, queue }, eventSeq) => {
        recordBuffer({ eventSeq, kind: 'queue/updated', taskId, queue });
        this.actions.hydrateQueuedMessages(taskId, queue);
      }),
      c.on('quota/updated', ({ snapshot: q }) => this.setState({ quotas: upsertQuotaSnapshot(this.state.quotas, q) }, { skipEffects: true })),
      c.on('kernel/notice', ({ level, message, taskId }) => this.actions.pushNotice(level, message, taskId)),
      c.on('engine/event', ({ taskId, seatId, event }, eventSeq) => {
        recordBuffer({ eventSeq, kind: 'engine/event', taskId, seatId, event });
        if (!agyCatalogRefreshed && event.type === 'session_ready' && event.backend === 'antigravity') {
          agyCatalogRefreshed = true;
          void this.refreshModels(c, 'antigravity', gen).then((ok) => { agyCatalogRefreshed = ok; });
        }
        this.applyEngineEvent(taskId, seatId, event);
      }),
      c.on('experience/updated', (ev) => {
        this.setState({ experienceChangeSeq: this.state.experienceChangeSeq + 1 }, { skipEffects: true });
        const currentDir = this.state.activeProjectDir;
        if (!currentDir || !matchesActiveWorkspace(ev.projectDir, currentDir, this.canonicalExpDir)) return;
        this.recentExpEvents.push({ seq: ++this.expEventSeq, ev });
        if (this.recentExpEvents.length > MAX_RECENT_EXP_EVENTS) this.recentExpEvents.splice(0, this.recentExpEvents.length - MAX_RECENT_EXP_EVENTS);
        void this.fetchActiveExperiences(c, currentDir, undefined, false);
      }),
      c.on('talent/updated', (ev) => {
        this.recentTalentEvents.push({ seq: ++this.talentEventSeq, ev });
        if (this.recentTalentEvents.length > MAX_RECENT_TALENT_EVENTS) {
          this.recentTalentEvents.splice(0, this.recentTalentEvents.length - MAX_RECENT_TALENT_EVENTS);
        }
        void this.triggerTalentRefresh(c, gen);
      }),
    ];
    this.unsubClientEvents = () => { for (const unsub of unsubs) unsub(); };
  }

  private async connect(): Promise<void> {
    const gen = ++this.connectionGen;
    this.teardownClient();
    if (this.injectedClient) {
      this.setState({ client: this.injectedClient, loading: true, connectionError: null });
      this.bindClientSubscriptions(this.injectedClient, gen);
      await this.bootstrapClient(this.injectedClient, gen);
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
    this.setState({ runtimeInfo: resolved.runtimeInfo, client: resolved.client });
    this.bindClientSubscriptions(resolved.client, gen);
    await this.bootstrapClient(resolved.client, gen);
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
      this.setState({ capabilities: hello.backends }, { skipEffects: true });

      const tSeq = ++this.talentListSeq;
      const rSeq = ++this.fieldRecordsSeq;
      const pSeq = ++this.talentProfilesSeq;
      const [taskList, talentList, fieldRecords, talentProfiles] = await Promise.all([
        c.call('task/list', { includeArchived: false }),
        c.call('talent/list', {}),
        c.call('fieldRecord/list', {}).catch(() => []),
        c.call('talent/profiles', {}).catch(() => null),
      ]);
      if (this.connectionGen !== gen) return;

      const bootstrapPatch: Partial<SwarmState> = {
        tasks: taskList,
        modelLists: this.state.modelLists.length > 0 ? this.state.modelLists : seedModelListsFromTalent(talentList),
      };
      if (this.talentListSeq === tSeq) bootstrapPatch.talent = talentList;
      if (this.fieldRecordsSeq === rSeq) bootstrapPatch.fieldRecords = fieldRecords;
      if (this.talentProfilesSeq === pSeq) bootstrapPatch.talentProfiles = talentProfiles;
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
        if (this.connectionGen === gen) {
          const seq = ++this.talentListSeq;
          void c.call('talent/list', {}).then((talent) => {
            if (this.connectionGen === gen && this.talentListSeq === seq) this.setState({ talent }, { skipEffects: true });
          }).catch(() => {});
        }
      });
      for (const b of BACKENDS) {
        void c.call('quota/refresh', { backend: b }).then((snaps) => {
          if (this.connectionGen !== gen) return;
          const incoming = snaps.filter((q) => q.backend === b);
          if (incoming.length > 0) this.setState({ quotas: [...this.state.quotas.filter((q) => q.backend !== b), ...incoming] }, { skipEffects: true });
        }).catch(() => {});
      }
    } catch (err) {
      if (this.connectionGen === gen) this.setState({ connectionError: err instanceof Error ? err.message : String(err) });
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
    if (clientChanged && this.workspaceMentions) {
      this.workspaceMentions = null;
      this.setState({}, { skipEffects: true });
    }
    if (client && draftDir) this.fetchDraftMentions(client, draftDir, true);
  }

  private fetchDraftMentions(c: KernelClient, projectDir: string, clearOnError: boolean): void {
    const reqVersion = ++this.workspaceMentionsVersion;
    void c.call('composer/workspaceMentionCandidates', { projectDir }).then(
      (candidates) => {
        if (this.state.client !== c || this.currentDraftProjectDir() !== projectDir || this.workspaceMentionsVersion !== reqVersion) return;
        this.workspaceMentions = { projectDir, candidates };
        this.setState({}, { skipEffects: true });
      },
      () => {
        if (!clearOnError || this.state.client !== c || this.workspaceMentionsVersion !== reqVersion) return;
        this.workspaceMentions = null;
        this.setState({}, { skipEffects: true });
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
    if (cleared) this.setState({ allPendingApprovals: this.recomputeAllPendingApprovals() }, { skipEffects: true });
    const pendingTasks = taskSummaries.filter((t) => t.pendingApprovals > 0);
    if (pendingTasks.length === 0) return;

    await Promise.all(pendingTasks.map(async (t) => {
      const buffer: BufferedEvent[] = [];
      this.inFlightBuffers.add(buffer);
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
        this.setState({ allPendingApprovals: this.recomputeAllPendingApprovals() }, { skipEffects: true });
      } catch { /* ignore transient failure */ } finally {
        this.inFlightBuffers.delete(buffer);
      }
    }));
  }

  private async loadTaskBundle(c: KernelClient, taskId: TaskId): Promise<void> {
    const buffer: BufferedEvent[] = [];
    this.inFlightBuffers.add(buffer);
    try {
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
    } finally {
      this.inFlightBuffers.delete(buffer);
    }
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
        if (!valid()) return;
        if (page.length === 0) break;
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
      if (foundResets.length > 0 && valid()) {
        this.backfilledResetsByTask = { ...this.backfilledResetsByTask, [taskId]: mergeBoardEvents(this.backfilledResetsByTask[taskId] ?? [], foundResets) };
        this.setState({ contextResetEvents: this.recomputeContextResets(this.state.boardEvents, taskId) }, { skipEffects: true });
      }
    } catch { /* non-fatal */ }
  }

  // ---- Workspace-Private Experience Sync -----------------------------------------------------

  private maybeSyncExperienceWorkspace(): void {
    const dir = this.state.activeProjectDir;
    const normKey = normalizeWorkspacePath(dir);
    const c = this.state.client;
    if (normKey === this.lastSyncedExpKey && c === this.lastSyncedExpClient && this.bootstrapGen === this.lastSyncedExpBootstrapGen) return;
    this.lastSyncedExpKey = normKey;
    this.lastSyncedExpClient = c;
    this.lastSyncedExpBootstrapGen = this.bootstrapGen;

    if (!normKey || !dir) {
      this.expRequestSeq++;
      this.canonicalExpDir = null;
      this.lastLoadedExpKey = null;
      this.rawExpState = EMPTY_EXPERIENCE_STATE;
      this.setState({}, { skipEffects: true });
      return;
    }
    const switching = this.lastLoadedExpKey !== normKey;
    if (switching) { this.expRequestSeq++; this.canonicalExpDir = null; }
    if (!c || this.bootstrapGen === 0) {
      if (switching) { this.lastLoadedExpKey = null; this.rawExpState = EMPTY_EXPERIENCE_STATE; this.setState({}, { skipEffects: true }); }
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
    this.setState({}, { skipEffects: true });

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
      this.setState({}, { skipEffects: true });
      return res;
    } catch (err) {
      if (isStale()) return null;
      this.rawExpState = {
        ...(this.rawExpState.workspaceKey === boundKey ? this.rawExpState : { ...EMPTY_EXPERIENCE_STATE, workspaceKey: boundKey }),
        loading: false, error: err instanceof Error ? err.message : String(err),
      };
      this.setState({}, { skipEffects: true });
      return null;
    }
  }

  private requireClient(): KernelClient {
    if (!this.state.client) throw new Error('当前未连接内核，请稍后重试');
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
    const beforeSeq = this.expEventSeq;
    const result = await fn(c);
    if (!this.recentExpEvents.some((item) => item.seq > beforeSeq && matchesEvent(item.ev, result)) && shouldFallback(result) && this.state.activeProjectDir && this.state.client === c) {
      void this.fetchActiveExperiences(c, this.state.activeProjectDir, undefined, false);
    }
    return result;
  }

  // ---- Talent Profile & Field Record Sync ----------------------------------------------------

  private triggerTalentRefresh(c: KernelClient, gen = this.connectionGen): Promise<void> {
    const run = this.refreshTalentBundle(c, gen).finally(() => {
      if (this.inFlightTalentRefresh === run) this.inFlightTalentRefresh = null;
    });
    this.inFlightTalentRefresh = run;
    return run;
  }

  private async refreshTalentBundle(c: KernelClient, gen: number): Promise<void> {
    const tSeq = ++this.talentListSeq;
    const rSeq = ++this.fieldRecordsSeq;
    const pSeq = ++this.talentProfilesSeq;
    const [talentRes, recordsRes, profilesRes] = await Promise.allSettled([
      c.call('talent/list', {}),
      c.call('fieldRecord/list', {}),
      c.call('talent/profiles', {}),
    ]);
    if (this.disposed || this.connectionGen !== gen || this.state.client !== c) return;
    const patch: Partial<SwarmState> = {};
    if (talentRes.status === 'fulfilled' && this.talentListSeq === tSeq) patch.talent = talentRes.value;
    if (recordsRes.status === 'fulfilled' && this.fieldRecordsSeq === rSeq) patch.fieldRecords = recordsRes.value;
    if (profilesRes.status === 'fulfilled' && this.talentProfilesSeq === pSeq) patch.talentProfiles = profilesRes.value;
    if (Object.keys(patch).length > 0) this.setState(patch, { skipEffects: true });
  }

  private async runTalentMutation<T>(
    fn: (c: KernelClient) => Promise<T>,
    matchesEvent: (ev: TalentUpdatedEvent, result: T) => boolean,
    shouldRefresh: (result: T) => boolean,
  ): Promise<T> {
    const c = this.requireClient();
    const gen = this.connectionGen;
    const beforeSeq = this.talentEventSeq;
    const result = await fn(c);
    if (this.disposed || this.connectionGen !== gen || this.state.client !== c || !shouldRefresh(result)) {
      return result;
    }
    if (this.recentTalentEvents.some((item) => item.seq > beforeSeq && matchesEvent(item.ev, result))) {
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
      this.setState({ notices: this.state.notices.filter((n) => n.id !== id) }, { skipEffects: true });
    }, safeMs);
    this.noticeTimers.set(id, { timer, remainingMs: safeMs, startedAt: Date.now() });
  }

  // ---- Stable Actions ------------------------------------------------------------------------

  private createActions(): SwarmActions {
    const withActiveTask = async (fn: (c: KernelClient, tid: TaskId) => Promise<void>) => {
      if (this.state.client && this.state.activeTaskId) await fn(this.state.client, this.state.activeTaskId);
    };
    const runQueueCall = async <T,>(taskId: TaskId, errPrefix: string, fallback: T, fn: (c: KernelClient) => Promise<T>): Promise<T> => {
      if (!this.state.client) return fallback;
      try { return await fn(this.state.client); }
      catch (err) { actions.pushNotice('error', `${errPrefix}：${err instanceof Error ? err.message : String(err)}`, taskId); return fallback; }
    };
    const runGateDecision = (key: string, taskId: TaskId, call: (c: KernelClient) => Promise<unknown>): Promise<void> => {
      const existing = this.inFlightDecisions.get(key);
      if (existing) return existing;
      const c = this.state.client;
      if (!c) return Promise.reject(new Error('当前任务未连接内核，请重试'));
      const run = (async () => {
        try {
          await call(c);
          if (this.state.activeTaskId === taskId) await actions.refreshActiveSnapshot();
          await actions.refreshTaskList();
        } finally { this.inFlightDecisions.delete(key); }
      })();
      this.inFlightDecisions.set(key, run);
      return run;
    };
    const matchesActiveExpDir = (dir: AbsPath) => matchesActiveWorkspace(dir, this.state.activeProjectDir, this.canonicalExpDir);

    const actions: SwarmActions = {
      retryConnection: async () => {
        if (typeof window !== 'undefined' && window.swarmDesktop) await window.swarmDesktop.retryKernel();
        await this.connect();
      },
      setPrimaryNav: (primaryNav: PrimaryNav) => this.setState({ primaryNav }),
      setCenterTab: (centerTab: CenterTab) => this.setState({ centerTab }),
      setTimelineActivityMode: (mode: TimelineActivityMode, targetTaskId?: TaskId) => {
        const tid = targetTaskId ?? this.state.activeTaskId;
        if (!tid || this.state.timelineActivityModeByTask[tid] === mode) return;
        const next = { ...this.state.timelineActivityModeByTask, [tid]: mode };
        saveTimelineActivityModes(next);
        this.setState({ timelineActivityModeByTask: next }, { skipEffects: true });
      },
      setRightPanelOpen: (next: boolean) => {
        if (this.state.centerTab === 'chat') this.manualRightPanelByTask.set(this.state.activeTaskId ?? DRAFT_PANEL_KEY, next);
        this.setState({ rightPanelOpen: next }, { skipEffects: true });
      },
      setSearchOpen: (searchOpen: boolean) => this.setState(searchOpen ? { searchOpen, paletteOpen: false } : { searchOpen }, { skipEffects: true }),
      requestOpenFile: (req) => this.setState({
        primaryNav: 'task', centerTab: 'files', searchOpen: false, paletteOpen: false,
        fileOpenRequest: { ...req, nonce: ++this.fileOpenNonce },
      }),
      clearFileOpenRequest: () => this.setState({ fileOpenRequest: null }, { skipEffects: true }),
      setPaletteOpen: (paletteOpen: boolean) => this.setState(paletteOpen ? { paletteOpen, searchOpen: false } : { paletteOpen }, { skipEffects: true }),
      updateDraftConfig: (patch: Partial<DraftTaskConfig>) => {
        const prev = this.state.draftConfig;
        const next: DraftTaskConfig = { ...prev, ...patch, model: patch.model ? { ...patch.model } : prev.model };
        saveDraftConfig(next);
        this.setState({ draftConfig: next });
      },
      startDraftTask: (presetProjectDir?: string | null) => {
        let draftConfig = this.state.draftConfig;
        const dir = presetProjectDir !== undefined ? presetProjectDir : this.state.snapshot?.task.id === this.state.activeTaskId ? this.state.snapshot.task.projectDir : undefined;
        if (dir !== undefined) { draftConfig = { ...draftConfig, projectDir: dir }; saveDraftConfig(draftConfig); }
        this.setState({ ...EMPTY_ACTIVE_TASK_PATCH, draftConfig, activeTaskId: null, switchingTask: false, primaryNav: 'task', centerTab: 'chat' });
      },
      setApprovalTrayOpen: (approvalTrayOpen: boolean) => this.setState({ approvalTrayOpen }, { skipEffects: true }),
      upsertQueuedMessage: (taskId, item) =>
        this.setState({ queuedMessagesByTask: upsertQueuedMessageInMap(this.state.queuedMessagesByTask, taskId, item) }, { skipEffects: true }),
      updateQueuedMessage: (taskId, queueId, text, mentions, attachments): Promise<CommandResult<'queue/update'> | null> =>
        runQueueCall(taskId, '更新排队消息失败', null, async (c) => {
          const res = await c.call('queue/update', { taskId, queueId, text, mentions, attachments });
          if (res.ok) actions.upsertQueuedMessage(taskId, res.item);
          return res;
        }),
      removeQueuedMessage: (taskId, queueId): Promise<boolean> =>
        runQueueCall(taskId, '删除排队消息失败', false, async (c) => {
          const res = await c.call('queue/remove', { taskId, queueId });
          this.setState({ queuedMessagesByTask: removeQueuedMessageFromMap(this.state.queuedMessagesByTask, taskId, queueId) }, { skipEffects: true });
          return res.removed;
        }),
      sendQueuedMessageNow: (taskId, queueId, strategy): Promise<QueueSendNowResult | null> =>
        runQueueCall(taskId, '提前发送失败', null, async (c) => {
          const res = await c.call('queue/sendNow', { taskId, queueId, strategy });
          if (res.outcome === 'dispatched' || res.outcome === 'steered') {
            this.setState({ queuedMessagesByTask: removeQueuedMessageFromMap(this.state.queuedMessagesByTask, taskId, queueId) }, { skipEffects: true });
          } else if (res.outcome === 'interrupting' || res.outcome === 'pending') {
            actions.upsertQueuedMessage(taskId, res.item);
          }
          return res;
        }),
      hydrateQueuedMessages: (taskId, items) => {
        const prev = this.state.queuedMessagesByTask;
        if (!items?.length) {
          if (!(taskId in prev)) return;
          const next = { ...prev }; delete next[taskId];
          this.setState({ queuedMessagesByTask: next }, { skipEffects: true });
        } else {
          this.setState({ queuedMessagesByTask: { ...prev, [taskId]: items } }, { skipEffects: true });
        }
      },
      setInspectedTool: (inspectedTool) => this.setState({ inspectedTool }, { skipEffects: true }),
      getSeatHandle: (taskId, seatId) =>
        (this.state.snapshot?.task.id === taskId ? this.state.snapshot.seats.find((s) => s.id === seatId)?.handle : undefined) ??
        this.seatHandlesByTask[taskId]?.[seatId] ?? seatId,
      getTaskTitle: (taskId) =>
        (this.state.snapshot?.task.id === taskId ? this.state.snapshot.task.title : this.state.tasks.find((t) => t.id === taskId)?.title) ?? taskId,
      dismissNotice: (id) => { this.clearNoticeTimer(id); this.setState({ notices: this.state.notices.filter((n) => n.id !== id) }, { skipEffects: true }); },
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
        const durationMs = NOTICE_AUTO_DISMISS_MS[level];
        const msg = message.trim();
        if (!msg) return;
        const prev = this.state.notices;
        const dupIdx = prev.findIndex((n) => n.level === level && n.message === msg && n.taskId === taskId);
        if (dupIdx >= 0) {
          const existing = prev[dupIdx]!;
          const merged: NoticeBanner = { ...existing, count: (existing.count ?? 1) + 1, createdAt: Date.now() };
          const paused = this.noticeTimers.get(existing.id)?.startedAt === null;
          this.setState({ notices: paused ? prev.map((n) => (n.id === existing.id ? merged : n)) : [...prev.slice(0, dupIdx), ...prev.slice(dupIdx + 1), merged] }, { skipEffects: true });
          if (!paused) this.scheduleNoticeAutoDismiss(existing.id, durationMs);
          return;
        }
        const id = this.noticeCounter++;
        const appended: NoticeBanner[] = [...prev, { id, level, message: msg, taskId, count: 1, createdAt: Date.now() }];
        if (appended.length > MAX_NOTICES) for (const ev of appended.slice(0, appended.length - MAX_NOTICES)) this.clearNoticeTimer(ev.id);
        this.setState({ notices: appended.slice(-MAX_NOTICES) }, { skipEffects: true });
        this.scheduleNoticeAutoDismiss(id, durationMs);
      },
      setFocusSeatId: (focusSeatId) => this.setState({ focusSeatId }, { skipEffects: true }),
      setDrawerSeatId: (drawerSeatId) => this.setState({ drawerSeatId }, { skipEffects: true }),
      jumpToSeq: async (taskId, seq, targetTab: CenterTab = 'board') => {
        if (this.state.activeTaskId !== taskId) await actions.selectTask(taskId);
        else this.setState({ primaryNav: 'task' });
        this.setState({ centerTab: targetTab });
        if (seq !== null) {
          this.setState({ highlightedSeq: seq }, { skipEffects: true });
          setTimeout(() => document.getElementById(`board-seq-${seq}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 80);
          setTimeout(() => { if (this.state.highlightedSeq === seq) this.setState({ highlightedSeq: null }, { skipEffects: true }); }, 1800);
        }
      },
      openDelivery: (assignmentId: AssignmentId) => {
        if (!this.state.activeTaskId) return;
        this.setState({ primaryNav: 'task', centerTab: 'diff', deliveryFocus: { taskId: this.state.activeTaskId, assignmentId, nonce: (this.state.deliveryFocus?.nonce ?? 0) + 1 } });
      },
      clearDeliveryFocus: () => this.setState({ deliveryFocus: null }, { skipEffects: true }),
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
      createTask: async (opts): Promise<CreatedTaskSnapshot | null> => {
        const c = this.state.client;
        if (!c) return null;
        const snap = await c.call('task/create', opts);
        const draftConfig: DraftTaskConfig = { projectDir: opts.projectDir, model: { ...opts.lead }, permission: opts.permission };
        saveDraftConfig(draftConfig);
        await actions.refreshTaskList();
        this.recordSeatHandles(snap.task.id, snap.seats);
        this.setState(
          {
            ...EMPTY_ACTIVE_TASK_PATCH, draftConfig, activeTaskId: snap.task.id, snapshot: snap,
            mentionCandidates: deriveCandidatesFromSeats(snap.task.id, snap.seats),
            switchingTask: false, primaryNav: 'task', centerTab: 'chat',
          },
          { deferEmit: true },
        );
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
        const nextQueued = { ...this.state.queuedMessagesByTask }; delete nextQueued[taskId];
        const nextStreams = { ...this.drainPendingStreams() }; delete nextStreams[taskId];
        const nextModes = { ...this.state.timelineActivityModeByTask };
        if (taskId in nextModes) { delete nextModes[taskId]; saveTimelineActivityModes(nextModes); }
        this.setState({ tasks: updated, queuedMessagesByTask: nextQueued, liveStreamsByTask: nextStreams, timelineActivityModeByTask: nextModes, allPendingApprovals: this.recomputeAllPendingApprovals() });
        if (this.state.activeTaskId === taskId) {
          if (updated[0]) { this.setState({ drawerSeatId: null, inspectedTool: null }, { skipEffects: true }); await actions.selectTask(updated[0].id); }
          else this.setState({ ...EMPTY_ACTIVE_TASK_PATCH, activeTaskId: null });
        }
      },
      decideStaffing: async (taskId, proposalSeq, decision, rows?: StaffingRow[]) => {
        const c = this.state.client;
        if (!c || this.state.activeTaskId !== taskId) return;
        await c.call('staffing/decide', { taskId, proposalSeq, decision, rows });
        await this.loadTaskBundle(c, taskId);
        await actions.refreshTaskList();
      },
      respondApproval: async (approvalId: ApprovalId, decision) => {
        const c = this.state.client;
        if (!c) return;
        const payload = decision === 'deny'
          ? { decision: 'deny' as const, message: '用户拒绝了此操作' }
          : { decision: 'allow' as const, scope: decision === 'allow_session' ? ('session' as const) : ('once' as const) };
        const updated = await c.call('approval/respond', { approvalId, decision: payload });
        this.recordApprovalDecision(updated);
        this.setState({ allPendingApprovals: this.recomputeAllPendingApprovals() }, { skipEffects: true });
        if (this.state.activeTaskId === updated.taskId) await actions.refreshActiveSnapshot();
        await actions.refreshTaskList();
      },
      respondApprovalBatch: async (approvalIds: ApprovalId[]): Promise<ApprovalBatchItem[]> => {
        const c = this.state.client;
        if (!c || approvalIds.length === 0) return [];
        const { results } = await c.call('approval/respondBatch', { approvalIds, decision: { decision: 'allow', scope: 'once' } });
        for (const r of results) if (r.ok && r.approval) this.recordApprovalDecision(r.approval);
        this.setState({ allPendingApprovals: this.recomputeAllPendingApprovals() }, { skipEffects: true });
        await actions.refreshActiveSnapshot();
        await actions.refreshTaskList();
        return results;
      },
      answerAskUser: async (taskId, gateSeq, answer, selectedOption) => {
        if (!this.state.client || this.state.activeTaskId !== taskId) throw new Error('当前任务未连接内核，请重试');
        const params = Array.isArray(answer) ? { taskId, gateSeq, answers: answer } : { taskId, gateSeq, answer, selectedOption };
        await this.state.client.call('gate/answerAskUser', params);
      },
      pauseAskUserTimeout: async (taskId, gateSeq) => {
        if (!this.state.client || this.state.activeTaskId !== taskId) throw new Error('当前任务未连接内核，请重试');
        await this.state.client.call('gate/pauseAskUserTimeout', { taskId, gateSeq });
      },
      cancelAskUser: async (taskId, gateSeq) => {
        if (!this.state.client || this.state.activeTaskId !== taskId) throw new Error('当前任务未连接内核，请重试');
        await this.state.client.call('gate/cancelAskUser', { taskId, gateSeq });
      },
      decideReviewEscalation: (taskId, gateSeq, decision: ReviewEscalationDecision) =>
        runGateDecision(`esc:${taskId}:${gateSeq}:${decision}`, taskId, (c) => c.call('review/decideEscalation', { taskId, gateSeq, decision })),
      waitForQuotaReset: (taskId, gateSeq) =>
        runGateDecision(`quota:${taskId}:${gateSeq}:wait`, taskId, (c) => c.call('gate/decideQuotaBlocked', { taskId, gateSeq, decision: 'wait' })),
      retrySeat: async (taskId, seatId) => {
        if (!this.state.client || this.state.activeTaskId !== taskId) throw new Error('当前任务未连接内核，请重试');
        await this.state.client.call('seat/retry', { taskId, seatId });
      },
      renameSeat: async (seatId, handle) => {
        const c = this.state.client;
        const tid = this.state.activeTaskId;
        if (!c || !tid) throw new Error('当前任务未连接内核，请重试');
        const res = await c.call('seat/rename', { taskId: tid, seatId, handle });
        this.setState({ mentionCandidates: applySeatUpdateToCandidates(this.state.mentionCandidates, res.seat) }, { skipEffects: true });
        await actions.refreshActiveSnapshot();
        await actions.refreshTaskList();
        return { migratedExperiences: res.migratedExperiences };
      },
      dismissSeat: (seatId, discardUnmergedWork) =>
        withActiveTask(async (c, tid) => {
          const dismissed = await c.call('seat/dismiss', { taskId: tid, seatId, discardUnmergedWork });
          this.setState({ mentionCandidates: applySeatUpdateToCandidates(this.state.mentionCandidates, dismissed) }, { skipEffects: true });
          await actions.refreshActiveSnapshot();
          await actions.refreshTaskList();
        }),
      clearIdleSeats: async (seatIds) => {
        const c = this.state.client;
        const tid = this.state.activeTaskId;
        if (!c || !tid) throw new Error('当前任务未连接内核，请重试');
        const result = await c.call('seat/clearIdleRoster', { taskId: tid, seatIds: [...seatIds] });
        let candidates = this.state.mentionCandidates;
        for (const seat of result.removed) candidates = applySeatUpdateToCandidates(candidates, seat);
        this.setState({ mentionCandidates: candidates }, { skipEffects: true });
        if (this.state.activeTaskId === tid) {
          await actions.refreshActiveSnapshot();
          await actions.refreshTaskList();
        }
        return result;
      },
      stageSeatModel: (seatId, model: ModelRef) => {
        const seat = this.state.snapshot?.seats.find((s) => s.id === seatId);
        const nextPending = { ...this.state.pendingSeatModels };
        if (seat && isSameModelRef(seat.model, model)) delete nextPending[seatId];
        else nextPending[seatId] = { ...model };
        this.setState({ pendingSeatModels: nextPending });
      },
      setSeatModel: (seatId, model: ModelRef) =>
        withActiveTask(async (c, tid) => {
          await c.call('seat/setModel', { taskId: tid, seatId, model });
          if (seatId in this.state.pendingSeatModels) {
            const nextPending = { ...this.state.pendingSeatModels };
            delete nextPending[seatId];
            this.setState({ pendingSeatModels: nextPending }, { skipEffects: true });
          }
          await actions.refreshActiveSnapshot();
        }),
      setSeatPermission: (seatId, permission: PermissionProfile, confirmFullAccess?: boolean) =>
        withActiveTask(async (c, tid) => { await c.call('seat/setPermission', { taskId: tid, seatId, permission, confirmFullAccess }); await actions.refreshActiveSnapshot(); }),
      interruptSeat: (seatId) => withActiveTask(async (c, tid) => { await c.call('session/interrupt', { taskId: tid, seatId }); }),
      compactSeat: (seatId) =>
        withActiveTask(async (c, tid) => {
          const res = await c.call('session/compact', { taskId: tid, seatId });
          actions.pushNotice('info', res.mode === 'native' ? '已触发原生上下文压缩' : '已触发摘要接力压缩', tid);
          await actions.refreshActiveSnapshot();
        }),
      resetSeatSession: (seatId) => withActiveTask(async (c, tid) => { await c.call('session/reset', { taskId: tid, seatId }); await actions.refreshActiveSnapshot(); }),
      refreshQuotas: async () => { if (this.state.client) this.setState({ quotas: await this.state.client.call('quota/refresh', {}) }, { skipEffects: true }); },
      confirmFieldRecord: async (id: FieldRecordId, summary: string) => {
        if (!this.state.client) return;
        const updated = await this.state.client.call('fieldRecord/confirm', { id, edits: { summary } });
        const prev = this.state.fieldRecords;
        this.setState({ fieldRecords: prev.some((r) => r.id === updated.id) ? prev.map((r) => (r.id === updated.id ? updated : r)) : [updated, ...prev] }, { skipEffects: true });
        await actions.refreshActiveSnapshot();
        actions.pushNotice('info', '实测记录已确认写入人才库', this.state.activeTaskId);
      },
      refreshTalentProfiles: async (): Promise<TalentProfileListResult | null> => {
        const c = this.state.client;
        if (!c) return null;
        const gen = this.connectionGen;
        const pSeq = ++this.talentProfilesSeq;
        const res = await c.call('talent/profiles', {});
        if (!this.disposed && this.connectionGen === gen && this.state.client === c && this.talentProfilesSeq === pSeq) {
          this.setState({ talentProfiles: res }, { skipEffects: true });
        }
        return res;
      },
      getTalentProfile: async (profileKey: string): Promise<ModelProfileDetail> =>
        this.requireClient().call('talent/profile', { profileKey }),
      decideFieldRecordBatch: async (params: CommandParams<'fieldRecord/decideBatch'>): Promise<FieldRecordBatchDecisionResult> =>
        this.runTalentMutation(
          (c) => c.call('fieldRecord/decideBatch', params),
          (ev, res) => ev.reason === 'records' && res.confirmed.every((r) => !r.profileKey || ev.profileKeys.includes(r.profileKey)),
          (res) => res.confirmed.length > 0,
        ),
      revokeFieldRecords: async (params: CommandParams<'fieldRecord/revoke'>): Promise<FieldRecordRevokeResult> =>
        this.runTalentMutation(
          (c) => c.call('fieldRecord/revoke', params),
          (ev, res) => ev.reason === 'records' && res.affectedProfiles.every((k) => ev.profileKeys.includes(k)),
          (res) => res.revoked.length > 0,
        ),
      createUserFieldRecord: async (params: CommandParams<'fieldRecord/userCreate'>): Promise<FieldRecord> =>
        this.runTalentMutation(
          (c) => c.call('fieldRecord/userCreate', params),
          (ev, res) => ev.reason === 'records' && (!res.profileKey || ev.profileKeys.includes(res.profileKey)),
          () => true,
        ),
      decideProfileProposal: async (params: CommandParams<'talent/decideProfileProposal'>): Promise<ProfileProposalDecisionResult> =>
        this.runTalentMutation(
          (c) => c.call('talent/decideProfileProposal', params),
          (ev, res) => ev.reason === 'claims' && ev.profileKeys.includes(res.profileKey),
          (res) => res.decision === 'approve',
        ),
      rollbackProfileRevision: async (profileKey: string, rev: number): Promise<ProfileRollbackResult> =>
        this.runTalentMutation(
          (c) => c.call('talent/rollbackProfileRevision', { profileKey, rev }),
          (ev, res) => ev.reason === 'claims' && ev.profileKeys.includes(res.profileKey),
          () => true,
        ),
      resolveTalentMirrorConflict: async (strategy: 'overwrite' | 'import'): Promise<RosterMirrorResolveResult> =>
        this.runTalentMutation(
          (c) => c.call('talent/resolveMirrorConflict', { strategy }),
          (ev) => ev.reason === 'mirror',
          () => true,
        ),
      refreshExperiences: async (params?: ExperienceListQueryParams): Promise<ExperienceListResult | null> => {
        const c = this.state.client;
        const targetDir = params?.projectDir ?? this.state.activeProjectDir;
        if (!c || !targetDir || !normalizeWorkspacePath(targetDir)) return null;
        const { projectDir: explicitDir, ...rest } = params ?? {};
        return explicitDir && !matchesActiveExpDir(explicitDir)
          ? c.call('experience/list', { status: 'all', ...rest, projectDir: targetDir })
          : this.fetchActiveExperiences(c, targetDir, rest, false);
      },
      listExperiences: async (params?: ExperienceListQueryParams): Promise<ExperienceListResult> => {
        const { projectDir: _ignored, ...rest } = params ?? {};
        return this.requireClient().call('experience/list', { status: 'all', ...rest, projectDir: this.resolveProjectDir(params?.projectDir) });
      },
      getExperience: async (id: ExperienceId): Promise<ExperienceEntry> => this.requireClient().call('experience/get', { id }),
      createExperience: async (params: ExperienceCreateInput): Promise<ExperienceEntry> =>
        this.runExpMutation((c) => c.call('experience/create', { ...params, projectDir: this.resolveProjectDir(params.projectDir) }), (ev, e) => ev.reason === 'created' && ev.entryId === e.id, (e) => matchesActiveExpDir(e.projectDir)),
      updateExperience: async (id: ExperienceId, patch: ExperienceUpdatePatch): Promise<ExperienceEntry> =>
        this.runExpMutation((c) => c.call('experience/update', { id, patch }), (ev, e) => ev.reason === 'updated' && ev.entryId === e.id, (e) => matchesActiveExpDir(e.projectDir)),
      setExperiencePinned: async (id: ExperienceId, pinned: boolean): Promise<ExperienceEntry> =>
        this.runExpMutation((c) => c.call('experience/setPinned', { id, pinned }), (ev, e) => ev.reason === 'updated' && ev.entryId === e.id, (e) => matchesActiveExpDir(e.projectDir)),
      setExperienceStatus: async (id: ExperienceId, status: ExperienceStatus): Promise<ExperienceEntry> =>
        this.runExpMutation((c) => c.call('experience/setStatus', { id, status }), (ev, e) => (ev.reason === 'expired' || ev.reason === 'restored' || ev.reason === 'updated') && ev.entryId === e.id, (e) => matchesActiveExpDir(e.projectDir)),
      deleteExperience: async (id: ExperienceId): Promise<{ ok: true; id: ExperienceId }> =>
        this.runExpMutation((c) => c.call('experience/delete', { id }), (ev) => ev.reason === 'deleted' && ev.entryId === id, () => true),
      promoteExperience: async (id: ExperienceId): Promise<ExperienceEntry> =>
        this.runExpMutation((c) => c.call('experience/promote', { id }), (ev, e) => ev.reason === 'promoted' && ev.entryId === e.id, (e) => matchesActiveExpDir(e.projectDir)),
      undoExperience: async (taskId: TaskId, seq: BoardSeq): Promise<ExperienceUndoResult> =>
        this.runExpMutation((c) => c.call('experience/undo', { taskId, seq }), (ev, r) => ev.reason === 'undo' && ev.entryId === r.entryId, (r) => r.undone && r.action !== 'already_undone'),
      cleanupExperiences: async (params?: ExperienceCleanupInput): Promise<ExperienceCleanupResult> =>
        this.runExpMutation((c) => c.call('experience/cleanup', { ...params, projectDir: this.resolveProjectDir(params?.projectDir) }), (ev) => ev.reason === 'cleanup', (r) => !r.dryRun && (r.mergedCount > 0 || r.prunedExpiredCount > 0) && matchesActiveExpDir(r.projectDir)),
      exportExperiences: async (params?: ExperienceExportInput): Promise<ExperienceExportResult> =>
        this.requireClient().call('experience/export', { ...params, projectDir: this.resolveProjectDir(params?.projectDir) }),
    };
    return actions;
  }
}
