import type {
  AbsPath,
  ApprovalBatchItem,
  ApprovalId,
  ApprovalRequest,
  AskUserQuestionAnswer,
  AssignmentId,
  BackendModelList,
  BoardEvent,
  BoardSeq,
  ClearIdleRosterResult,
  CommandResult,
  CreatedTaskSnapshot,
  DraftAttachment,
  DraftMention,
  EngineCapabilities,
  ExperienceCleanupResult,
  ExperienceEntry,
  ExperienceExportResult,
  ExperienceId,
  ExperienceListResult,
  ExperienceScopeAlert,
  ExperienceStatus,
  ExperienceUndoResult,
  ExperienceUpdatePatch,
  KernelClient,
  MentionCandidate,
  ModelRef,
  PermissionProfile,
  QueuedMessageId,
  QueueSendNowResult,
  QuotaSnapshot,
  ReviewEscalationDecision,
  SeatId,
  StaffingRow,
  TaskId,
  TaskSummary,
} from '@swarmide/shared';
import type { DesktopRuntimeInfo } from '@shared-desktop/desktopApi';
import type { InspectedToolTarget, QueuedMessageItem } from './timelineTypes';
import type {
  ActiveSnapshot,
  CapturedDiffFile,
  CenterTab,
  SeatPlanMap,
  DraftTaskConfig,
  NoticeBanner,
  PrimaryNav,
  TimelineActivityMode,
} from './taskState';
import type { LiveSeatStream } from './streamState';
import type { ExperienceCleanupInput, ExperienceCreateInput, ExperienceExportInput, ExperienceListQueryParams } from './experienceHelper';

interface DeliveryFocus {
  taskId: TaskId;
  assignmentId: AssignmentId;
  nonce: number;
}
interface ActionDockFocus {
  taskId: TaskId;
  gateSeq: BoardSeq;
  nonce: number;
}

export interface ExperienceSlice {
  activeProjectDir: AbsPath | null;
  experienceEntries: ExperienceEntry[];
  experienceMirrorDir: AbsPath | null;
  experienceSeatHandles: string[];
  experienceOverThreshold: ExperienceScopeAlert[];
  experienceLoading: boolean;
  experienceError: string | null;
}

interface FileOpenRequest {
  /** 项目目录或成员工作树；path 相对于它。 */
  root: string;
  path: string;
  abs: string;
  line?: number;
  nonce: number;
}

export interface SwarmState extends ExperienceSlice {
  /** 每收到一次内核 experience/updated（不限工作区）递增，供按编号缓存经验详情的视图失效重拉。 */
  experienceChangeSeq: number;
  client: KernelClient | null;
  runtimeInfo: DesktopRuntimeInfo | null;
  connectionError: string | null;
  loading: boolean;
  switchingTask: boolean;
  primaryNav: PrimaryNav;
  centerTab: CenterTab;
  timelineActivityMode: TimelineActivityMode;
  timelineActivityModeByTask: Record<string, TimelineActivityMode>;
  rightPanelOpen: boolean;
  searchOpen: boolean;
  paletteOpen: boolean;
  /** 会话/时间线里点本地文件链接后，请求内置文件面板打开（path 相对于 root）。 */
  fileOpenRequest: FileOpenRequest | null;
  /** 点击本机网址后，请求「预览」标签打开它。 */
  previewRequest: { url: string; nonce: number } | null;
  draftConfig: DraftTaskConfig;
  approvalTrayOpen: boolean;
  capabilities: EngineCapabilities[];
  modelLists: BackendModelList[];
  quotas: QuotaSnapshot[];
  tasks: TaskSummary[];
  /** Local-only map of taskId -> latest seen `lastResultAt` timestamp (persisted in localStorage). */
  taskSeenById: Record<string, number>;
  activeTaskId: TaskId | null;
  snapshot: ActiveSnapshot | null;
  boardEvents: BoardEvent[];
  /** 当前活动任务各座位的计划进度（task/get 水合 + seatPlan/updated 增量；切任务即清空）。 */
  seatPlans: SeatPlanMap;

  draftMentionCandidates: MentionCandidate[];
  liveStreams: Record<string, LiveSeatStream>;
  liveStreamsByTask: Record<string, Record<string, LiveSeatStream>>;
  queuedMessages: QueuedMessageItem[];
  queuedMessagesByTask: Record<string, QueuedMessageItem[]>;
  inspectedTool: InspectedToolTarget | null;
  capturedDiffsByTask: Record<string, CapturedDiffFile[]>;
  allPendingApprovals: ApprovalRequest[];
  decisionTodoByTask: Record<string, number>;
  globalPendingCount: number;
  notices: NoticeBanner[];
  pendingSeatModels: Record<string, ModelRef>;
  focusSeatId: SeatId | null;
  drawerSeatId: SeatId | null;
  highlightedSeq: BoardSeq | null;
  deliveryFocus: DeliveryFocus | null;
  actionDockFocus: ActionDockFocus | null;
}

export interface SwarmActions {
  retryConnection: () => Promise<void>;
  setPrimaryNav: (nav: PrimaryNav) => void;
  setCenterTab: (tab: CenterTab) => void;
  setTimelineActivityMode: (mode: TimelineActivityMode, taskId?: TaskId) => void;
  setRightPanelOpen: (open: boolean) => void;
  setSearchOpen: (open: boolean) => void;
  setPaletteOpen: (open: boolean) => void;
  requestOpenFile: (req: { root: string; path: string; abs: string; line?: number }) => void;
  clearFileOpenRequest: () => void;
  requestPreview: (url: string) => void;
  clearPreviewRequest: () => void;
  updateDraftConfig: (patch: Partial<DraftTaskConfig>, opts?: { rememberIsolated?: boolean }) => void;
  startDraftTask: (presetProjectDir?: string | null) => void;
  setApprovalTrayOpen: (open: boolean) => void;
  upsertQueuedMessage: (taskId: TaskId, item: QueuedMessageItem) => void;
  updateQueuedMessage: (
    taskId: TaskId,
    queueId: QueuedMessageId,
    text: string,
    mentions: DraftMention[],
    attachments?: DraftAttachment[],
  ) => Promise<CommandResult<'queue/update'> | null>;
  removeQueuedMessage: (taskId: TaskId, queueId: QueuedMessageId) => Promise<boolean>;
  sendQueuedMessageNow: (taskId: TaskId, queueId: QueuedMessageId, strategy?: 'steer' | 'interrupt') => Promise<QueueSendNowResult | null>;
  hydrateQueuedMessages: (taskId: TaskId, items: QueuedMessageItem[]) => void;
  setInspectedTool: (target: InspectedToolTarget | null) => void;
  getSeatHandle: (taskId: TaskId, seatId: SeatId) => string;
  getTaskTitle: (taskId: TaskId) => string;
  dismissNotice: (id: number) => void;
  pauseNoticeDismiss: (id: number) => void;
  resumeNoticeDismiss: (id: number) => void;
  setFocusSeatId: (seatId: SeatId | null) => void;
  setDrawerSeatId: (seatId: SeatId | null) => void;
  jumpToSeq: (taskId: TaskId, seq: BoardSeq | null, targetTab?: CenterTab) => Promise<void>;
  openDelivery: (assignmentId: AssignmentId) => void;
  clearDeliveryFocus: () => void;
  openActionDockGate: (taskId: TaskId, gateSeq: BoardSeq) => void;
  clearActionDockFocus: () => void;
  selectTask: (taskId: TaskId) => Promise<void>;
  refreshTaskList: () => Promise<void>;
  refreshActiveSnapshot: () => Promise<void>;
  createTask: (opts: {
    title?: string;
    projectDir: string | null;
    lead: ModelRef;
    permission: PermissionProfile;
    isolatedWorktree?: boolean;
  }) => Promise<CreatedTaskSnapshot | null>;
  renameTask: (taskId: TaskId, title: string) => Promise<void>;
  listArchivedTasks: () => Promise<TaskSummary[]>;
  unarchiveTask: (taskId: TaskId) => Promise<void>;
  archiveTask: (taskId: TaskId) => Promise<void>;
  decideStaffing: (taskId: TaskId, proposalSeq: BoardSeq, decision: 'approve' | 'reject', rows?: StaffingRow[]) => Promise<void>;
  respondApproval: (approvalId: ApprovalId, decision: 'allow_once' | 'allow_session' | 'deny', reason?: string) => Promise<void>;
  respondApprovalBatch: (approvalIds: ApprovalId[]) => Promise<ApprovalBatchItem[]>;
  /** 按多题协议逐题提交结构化回答。 */
  answerAskUser: (taskId: TaskId, gateSeq: BoardSeq, answers: AskUserQuestionAnswer[]) => Promise<void>;
  /** 用户在问答面板产生交互时暂停主控提问的超时自动采纳。 */
  pauseAskUserTimeout: (taskId: TaskId, gateSeq: BoardSeq) => Promise<void>;
  /** 关闭提问：内核直接暂停任务，不唤醒主控。 */
  cancelAskUser: (taskId: TaskId, gateSeq: BoardSeq) => Promise<void>;
  decideReviewEscalation: (taskId: TaskId, gateSeq: BoardSeq, decision: ReviewEscalationDecision) => Promise<void>;
  waitForQuotaReset: (taskId: TaskId, gateSeq: BoardSeq) => Promise<void>;
  retrySeat: (taskId: TaskId, seatId: SeatId) => Promise<void>;
  renameSeat: (seatId: SeatId, handle: string) => Promise<void>;
  dismissSeat: (seatId: SeatId, discardUnmergedWork: boolean) => Promise<void>;
  /** 仅从当前任务移除闲置的花名册副本（seat/clearIdleRoster）；内核逐个复核，不符合条件的进入 skipped。 */
  clearIdleSeats: (seatIds: readonly SeatId[]) => Promise<ClearIdleRosterResult>;
  stageSeatModel: (seatId: SeatId, model: ModelRef) => void;
  setSeatModel: (seatId: SeatId, model: ModelRef) => Promise<void>;
  setSeatPermission: (seatId: SeatId, permission: PermissionProfile, confirmFullAccess?: boolean) => Promise<void>;
  interruptSeat: (seatId: SeatId) => Promise<void>;
  compactSeat: (seatId: SeatId) => Promise<void>;
  resetSeatSession: (seatId: SeatId) => Promise<void>;
  pushNotice: (level: 'info' | 'warn' | 'error', message: string, taskId?: TaskId | null) => void;
  refreshQuotas: () => Promise<void>;
  refreshExperiences: (params?: ExperienceListQueryParams) => Promise<ExperienceListResult | null>;
  listExperiences: (params?: ExperienceListQueryParams) => Promise<ExperienceListResult>;
  getExperience: (id: ExperienceId) => Promise<ExperienceEntry>;
  createExperience: (params: ExperienceCreateInput) => Promise<ExperienceEntry>;
  updateExperience: (id: ExperienceId, patch: ExperienceUpdatePatch) => Promise<ExperienceEntry>;
  setExperiencePinned: (id: ExperienceId, pinned: boolean) => Promise<ExperienceEntry>;
  setExperienceStatus: (id: ExperienceId, status: ExperienceStatus) => Promise<ExperienceEntry>;
  deleteExperience: (id: ExperienceId) => Promise<{ ok: true; id: ExperienceId }>;
  promoteExperience: (id: ExperienceId) => Promise<ExperienceEntry>;
  undoExperience: (taskId: TaskId, seq: BoardSeq) => Promise<ExperienceUndoResult>;
  cleanupExperiences: (params?: ExperienceCleanupInput) => Promise<ExperienceCleanupResult>;
  exportExperiences: (params?: ExperienceExportInput) => Promise<ExperienceExportResult>;
}

export type SwarmContextValue = SwarmState & SwarmActions;
