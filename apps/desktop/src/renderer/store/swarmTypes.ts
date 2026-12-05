import type {
  AbsPath, ApprovalBatchItem, ApprovalId, ApprovalRequest, AssignmentId, BackendModelList, BoardEvent, BoardSeq,
  CommandResult, CreatedTaskSnapshot, DraftAttachment, DraftMention, EngineCapabilities, ExperienceCleanupResult,
  ExperienceEntry, ExperienceExportResult, ExperienceId, ExperienceListResult, ExperienceScopeAlert, ExperienceStatus,
  ExperienceUndoResult, ExperienceUpdatePatch, FieldRecord, FieldRecordId, KernelClient, MentionCandidate, ModelRef,
  PermissionProfile, QueuedMessageId, QueueSendNowResult, QuotaSnapshot, ReviewEscalationDecision, SeatId, StaffingRow,
  TalentCandidate, TaskId, TaskSnapshot, TaskSummary,
} from '@swarmide/shared';
import type { DesktopRuntimeInfo } from '@shared-desktop/desktopApi';
import type { InspectedToolTarget, QueuedMessageItem } from '../components/timeline/types';
import type { CapturedDiffFile, CenterTab, DraftTaskConfig, NoticeBanner, PrimaryNav, TimelineActivityMode } from './taskState';
import type { LiveSeatStream } from './streamState';
import type { ExperienceCleanupInput, ExperienceCreateInput, ExperienceExportInput, ExperienceListQueryParams } from './experienceHelper';

export interface DeliveryFocus { taskId: TaskId; assignmentId: AssignmentId; nonce: number; }

export interface ExperienceSlice {
  activeProjectDir: AbsPath | null;
  experienceEntries: ExperienceEntry[];
  experienceMirrorDir: AbsPath | null;
  experienceSeatHandles: string[];
  experienceOverThreshold: ExperienceScopeAlert[];
  experienceLoading: boolean;
  experienceError: string | null;
}

export interface FileOpenRequest { path: string; abs: string; line?: number; nonce: number }

export interface SwarmState extends ExperienceSlice {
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
  /** 会话/时间线里点本地文件链接后，请求内置文件面板打开（path 为项目内相对路径）。 */
  fileOpenRequest: FileOpenRequest | null;
  draftConfig: DraftTaskConfig;
  approvalTrayOpen: boolean;
  capabilities: EngineCapabilities[];
  modelLists: BackendModelList[];
  quotas: QuotaSnapshot[];
  talent: TalentCandidate[];
  fieldRecords: FieldRecord[];
  tasks: TaskSummary[];
  activeTaskId: TaskId | null;
  snapshot: TaskSnapshot | null;
  boardEvents: BoardEvent[];
  contextResetEvents: BoardEvent[];
  mentionCandidates: MentionCandidate[];
  draftMentionCandidates: MentionCandidate[];
  liveStreams: Record<string, LiveSeatStream>;
  liveStreamsByTask: Record<string, Record<string, LiveSeatStream>>;
  queuedMessages: QueuedMessageItem[];
  queuedMessagesByTask: Record<string, QueuedMessageItem[]>;
  inspectedTool: InspectedToolTarget | null;
  capturedDiffsByTask: Record<string, CapturedDiffFile[]>;
  allPendingApprovals: ApprovalRequest[];
  globalPendingCount: number;
  notices: NoticeBanner[];
  pendingSeatModels: Record<string, ModelRef>;
  focusSeatId: SeatId | null;
  drawerSeatId: SeatId | null;
  highlightedSeq: BoardSeq | null;
  deliveryFocus: DeliveryFocus | null;
}

export interface SwarmActions {
  retryConnection: () => Promise<void>;
  setPrimaryNav: (nav: PrimaryNav) => void;
  setCenterTab: (tab: CenterTab) => void;
  setTimelineActivityMode: (mode: TimelineActivityMode, taskId?: TaskId) => void;
  setRightPanelOpen: (open: boolean) => void;
  setSearchOpen: (open: boolean) => void;
  setPaletteOpen: (open: boolean) => void;
  requestOpenFile: (req: { path: string; abs: string; line?: number }) => void;
  clearFileOpenRequest: () => void;
  updateDraftConfig: (patch: Partial<DraftTaskConfig>) => void;
  startDraftTask: (presetProjectDir?: string | null) => void;
  setApprovalTrayOpen: (open: boolean) => void;
  upsertQueuedMessage: (taskId: TaskId, item: QueuedMessageItem) => void;
  updateQueuedMessage: (taskId: TaskId, queueId: QueuedMessageId, text: string, mentions: DraftMention[], attachments?: DraftAttachment[]) => Promise<CommandResult<'queue/update'> | null>;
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
  selectTask: (taskId: TaskId) => Promise<void>;
  refreshTaskList: () => Promise<void>;
  refreshActiveSnapshot: () => Promise<void>;
  createTask: (opts: { title?: string; projectDir: string | null; lead: ModelRef; permission: PermissionProfile }) => Promise<CreatedTaskSnapshot | null>;
  renameTask: (taskId: TaskId, title: string) => Promise<void>;
  archiveTask: (taskId: TaskId) => Promise<void>;
  decideStaffing: (taskId: TaskId, proposalSeq: BoardSeq, decision: 'approve' | 'reject', rows?: StaffingRow[]) => Promise<void>;
  respondApproval: (approvalId: ApprovalId, decision: 'allow_once' | 'allow_session' | 'deny') => Promise<void>;
  respondApprovalBatch: (approvalIds: ApprovalId[]) => Promise<ApprovalBatchItem[]>;
  answerAskUser: (taskId: TaskId, gateSeq: BoardSeq, answer: string, selectedOption?: string) => Promise<void>;
  decideReviewEscalation: (taskId: TaskId, gateSeq: BoardSeq, decision: ReviewEscalationDecision) => Promise<void>;
  waitForQuotaReset: (taskId: TaskId, gateSeq: BoardSeq) => Promise<void>;
  retrySeat: (taskId: TaskId, seatId: SeatId) => Promise<void>;
  renameSeat: (seatId: SeatId, handle: string) => Promise<{ migratedExperiences: number }>;
  dismissSeat: (seatId: SeatId, discardUnmergedWork: boolean) => Promise<void>;
  stageSeatModel: (seatId: SeatId, model: ModelRef) => void;
  setSeatModel: (seatId: SeatId, model: ModelRef) => Promise<void>;
  setSeatPermission: (seatId: SeatId, permission: PermissionProfile, confirmFullAccess?: boolean) => Promise<void>;
  interruptSeat: (seatId: SeatId) => Promise<void>;
  compactSeat: (seatId: SeatId) => Promise<void>;
  resetSeatSession: (seatId: SeatId) => Promise<void>;
  pushNotice: (level: 'info' | 'warn' | 'error', message: string, taskId?: TaskId | null) => void;
  refreshQuotas: () => Promise<void>;
  confirmFieldRecord: (id: FieldRecordId, summary: string) => Promise<void>;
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
