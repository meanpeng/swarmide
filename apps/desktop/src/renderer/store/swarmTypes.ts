import type {
  AbsPath, ApprovalBatchItem, ApprovalId, ApprovalRequest, AskUserQuestionAnswer, AssignmentId, BackendModelList, BoardEvent, BoardSeq, ClearIdleRosterResult,
  CommandParams, CommandResult, CreatedTaskSnapshot, DraftAttachment, DraftMention, EngineCapabilities,
  ExperienceCleanupResult, ExperienceEntry, ExperienceExportResult, ExperienceId, ExperienceListResult,
  ExperienceScopeAlert, ExperienceStatus, ExperienceUndoResult, ExperienceUpdatePatch, FieldRecord,
  FieldRecordBatchDecisionResult, FieldRecordId, FieldRecordRevokeResult, KernelClient, MentionCandidate,
  ModelProfileDetail, ModelRef, PermissionProfile, ProfileProposalDecisionResult, ProfileRollbackResult,
  QueuedMessageId, QueueSendNowResult, QuotaSnapshot, ReviewEscalationDecision, RosterMirrorResolveResult,
  SeatId, StaffingRow, TalentCandidate, TalentProfileListResult, TaskId, TaskSnapshot, TaskSummary,
  RosterChangeDecisionResult,
} from '@swarmide/shared';
import type { DesktopRuntimeInfo } from '@shared-desktop/desktopApi';
import type { InspectedToolTarget, QueuedMessageItem } from './timelineTypes';
import type { CapturedDiffFile, CenterTab, SeatPlanMap, DraftTaskConfig, NoticeBanner, PrimaryNav, TimelineActivityMode } from './taskState';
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
  /** 会话/时间线里点本地文件链接后，请求内置文件面板打开（path 为项目内相对路径）。 */
  fileOpenRequest: FileOpenRequest | null;
  draftConfig: DraftTaskConfig;
  approvalTrayOpen: boolean;
  capabilities: EngineCapabilities[];
  modelLists: BackendModelList[];
  quotas: QuotaSnapshot[];
  talent: TalentCandidate[];
  fieldRecords: FieldRecord[];
  talentProfiles: TalentProfileListResult | null;
  tasks: TaskSummary[];
  activeTaskId: TaskId | null;
  snapshot: TaskSnapshot | null;
  boardEvents: BoardEvent[];
  /** 当前活动任务各座位的计划进度（task/get 水合 + seatPlan/updated 增量；切任务即清空）。 */
  seatPlans: SeatPlanMap;
  mentionCandidates: MentionCandidate[];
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
  /** 旧签名 `(answer, selectedOption)` 仍可用；传结构化 `answers` 数组时按多题协议逐题提交。 */
  answerAskUser: (taskId: TaskId, gateSeq: BoardSeq, answer: string | AskUserQuestionAnswer[], selectedOption?: string) => Promise<void>;
  /** 用户在问答面板产生交互时暂停主控提问的超时自动采纳。 */
  pauseAskUserTimeout: (taskId: TaskId, gateSeq: BoardSeq) => Promise<void>;
  /** 关闭提问：内核直接暂停任务，不唤醒主控。 */
  cancelAskUser: (taskId: TaskId, gateSeq: BoardSeq) => Promise<void>;
  decideReviewEscalation: (taskId: TaskId, gateSeq: BoardSeq, decision: ReviewEscalationDecision) => Promise<void>;
  waitForQuotaReset: (taskId: TaskId, gateSeq: BoardSeq) => Promise<void>;
  /** 批准/拒绝主控提出的成员治理变更（roster_change）；内核在批准时做 CAS 校验，状态漂移会返回 superseded。 */
  decideRosterChange: (taskId: TaskId, gateSeq: BoardSeq, decision: 'approve' | 'reject') => Promise<RosterChangeDecisionResult>;
  retrySeat: (taskId: TaskId, seatId: SeatId) => Promise<void>;
  renameSeat: (seatId: SeatId, handle: string) => Promise<{ migratedExperiences: number }>;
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
  confirmFieldRecord: (id: FieldRecordId, summary: string) => Promise<void>;
  refreshTalentProfiles: () => Promise<TalentProfileListResult | null>;
  getTalentProfile: (profileKey: string) => Promise<ModelProfileDetail>;
  decideFieldRecordBatch: (params: CommandParams<'fieldRecord/decideBatch'>) => Promise<FieldRecordBatchDecisionResult>;
  revokeFieldRecords: (params: CommandParams<'fieldRecord/revoke'>) => Promise<FieldRecordRevokeResult>;
  createUserFieldRecord: (params: CommandParams<'fieldRecord/userCreate'>) => Promise<FieldRecord>;
  decideProfileProposal: (params: CommandParams<'talent/decideProfileProposal'>) => Promise<ProfileProposalDecisionResult>;
  rollbackProfileRevision: (profileKey: string, rev: number) => Promise<ProfileRollbackResult>;
  resolveTalentMirrorConflict: (strategy: 'overwrite' | 'import') => Promise<RosterMirrorResolveResult>;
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
