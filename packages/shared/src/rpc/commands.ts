import type {
  AbsPath, ApprovalId, AssignmentId, BackendKind, BoardSeq, Effort, ExperienceId, FieldRecordId, ModelRef, PermissionProfile, QueuedMessageId, SeatId, TaskId,
} from '../core';
import type {
  ApprovalRequest, Assignment, ComposerRoute, DraftAttachment, DraftMention, FollowUpMode, MentionCandidate, MentionRejection, QueuedMessage, Seat, TalentCandidate, Task, TaskStatus, PersistedTurnStep,
} from '../domain';
import type { BoardEvent } from '../board/events';
import type { CheckpointPhase, MergePreviewResult, ReviewEscalationDecision, StaffingRow } from '../decisions';
import type { TurnSummary } from '../views/turn';
import type { AskUserQuestionAnswer, AskUserResolvedBy } from '../ask-user';
import type { EngineCapabilities, ApprovalDecision } from '../engine';
import type { QuotaSnapshot, TaskMetrics } from '../metrics';
import type { DeliveryDiffResult, DeliverySummary } from '../delivery';
import type {
  ExperienceCleanupParams, ExperienceCleanupResult, ExperienceCreateParams, ExperienceEntry, ExperienceExportParams, ExperienceExportResult, ExperienceListParams, ExperienceListResult, ExperienceStatus, ExperienceUndoResult, ExperienceUpdatePatch,
} from '../experience';
import type {
  ExpectedFieldRecordDraft, FieldRecord, FieldRecordBatchDecision, FieldRecordBatchDecisionResult, FieldRecordBatchItemDecision, FieldRecordConfounder, FieldRecordListParams, FieldRecordRevokeResult, ModelProfileDetail, ProfileProposalDecisionResult, ProfileRollbackResult, RoleCategory, RosterMirrorResolveResult, TalentProfileListResult,
} from '../talent';

import type { TaskSnapshot, TaskSummary } from '../views/task';

export interface ClearIdleRosterResult {
  removed: Seat[];
  skipped: Array<{ seatId: SeatId; handle: string; reason: string }>;
}

export interface WorktreeCleanupReport {
  removed: AbsPath[];
  deletedBranches: string[];
  retained: { path: AbsPath; branch: string; seatId: SeatId | null; reason: string }[];
  failed?: { path: AbsPath; branch: string; seatId: SeatId | null; reason: string }[];
}

export interface MergeApplyResult {
  status: 'merged' | 'stale' | 'conflict';
  mergedSha: string | null;
  cleanup?: WorktreeCleanupReport;
}

export interface AnswerAskUserParams {
  taskId: TaskId;
  gateSeq: BoardSeq;
  /** 旧版单题回答文本；传 `answers` 时可省略。 */
  answer?: string;
  selectedOption?: string | null;
  /** 结构化批量回答（每题一项，未列出的题视为跳过）。 */
  answers?: AskUserQuestionAnswer[];
}

export interface AnswerAskUserResult {
  gateSeq: BoardSeq;
  receiptSeq: BoardSeq;
  answer: string;
  selectedOption: string | null;
  answers?: AskUserQuestionAnswer[];
  resolvedBy?: AskUserResolvedBy;
}

export interface PauseAskUserTimeoutResult {
  gateSeq: BoardSeq;
  /** gate 已被回答/取消时为 resolved，倒计时无需再暂停。 */
  status: 'pending' | 'resolved';
  timeoutPaused: boolean;
}

export interface CancelAskUserResult {
  gateSeq: BoardSeq;
  receiptSeq: BoardSeq;
  taskStatus: TaskStatus;
}

export interface CreatedTaskSnapshot extends TaskSnapshot {
  inheritedSeatIds: Partial<Record<SeatId, SeatId>>;
}

export interface RosterChangeAppliedItem {
  seatId: SeatId;
  handle: string;
  kind: 'patch' | 'dismiss';
  summary: string[];
  promoted?: boolean;
  mergeInto?: string;
  migratedExperiences?: number;
  deduplicatedExperiences?: number;
  skippedCopyTasks?: Array<{ taskId: TaskId; title: string; reason: string }>;
}

export interface RosterChangeDecisionResult {
  gateSeq: BoardSeq;
  status: 'approved' | 'rejected' | 'superseded';
  receiptSeq: BoardSeq;
  applied?: RosterChangeAppliedItem[];
  auditSeq?: BoardSeq;
  reason?: string;
}

export interface SearchHit {
  taskId: TaskId;
  seq: BoardSeq | null;
  title: string;
  snippet: string;
}

export interface BackendModelList {
  backend: BackendKind;
  models: { modelId: string; label: string; efforts: Effort[]; isDefault: boolean; windowTokens?: number }[];
  fetchedAt: number;
  error: string | null;
}

export interface WorkspaceFileEntry {
  path: string;
  absPath: AbsPath;
  sizeBytes?: number;
}

export interface GitStatusFile {
  path: string;
  status: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked';
  staged: boolean;
  additions: number | null;
  deletions: number | null;
  unifiedDiff: string | null;
  /** Content & Git-status fingerprint for optimistic concurrency checks on `git/revert`. */
  fingerprint?: string;
}

export interface GitWorkspaceStatus {
  isGitRepo: boolean;
  branch: string | null;
  headSha: string | null;
  files: GitStatusFile[];
  rawDiffStat: string;
}

export interface SlashCommandItem {
  name: string;
  description: string;
  source: 'builtin' | 'claude' | 'agy' | 'codex';
  action: 'ui' | 'prompt';
  promptTemplate?: string;
}

export interface RpcCommands {
  'kernel/hello': { params: { uiVersion: string; contractVersion: string }; result: { kernelVersion: string; contractVersion: string; backends: EngineCapabilities[] } };
  'task/list': { params: { query?: string; includeArchived?: boolean }; result: TaskSummary[] };
  'task/create': { params: { title?: string; projectDir: AbsPath | null; lead: ModelRef; permission: PermissionProfile }; result: CreatedTaskSnapshot };
  'task/get': { params: { taskId: TaskId }; result: TaskSnapshot };
  'task/metrics': { params: { taskId: TaskId }; result: TaskMetrics };
  'task/rename': { params: { taskId: TaskId; title: string }; result: Task };
  'task/archive': { params: { taskId: TaskId }; result: Task };
  'board/page': { params: { taskId: TaskId; beforeSeq?: BoardSeq; limit: number }; result: BoardEvent[] };
  'turn/steps': { params: { taskId: TaskId; kernelTurnId: string }; result: { steps: PersistedTurnStep[] } };
  'turn/summaries': { params: { taskId: TaskId; kernelTurnIds?: string[]; fromSeq?: BoardSeq; toSeq?: BoardSeq }; result: TurnSummary[] };
  'composer/mentionCandidates': { params: { taskId: TaskId }; result: MentionCandidate[] };
  'composer/workspaceMentionCandidates': { params: { projectDir: AbsPath }; result: MentionCandidate[] };
  'composer/previewRoute': { params: ComposerDraft; result: { route: ComposerRoute | null; rejections: MentionRejection[] } };
  'composer/send': { params: ComposerDraft & { clientMessageId: string }; result: ComposerSendResult };
  'queue/list': { params: { taskId: TaskId }; result: QueuedMessage[] };
  'queue/update': {
    params: { taskId: TaskId; queueId: QueuedMessageId; text: string; mentions: DraftMention[]; attachments?: DraftAttachment[] };
    result: { ok: true; item: QueuedMessage } | { ok: false; rejections: MentionRejection[] };
  };
  'queue/remove': { params: { taskId: TaskId; queueId: QueuedMessageId }; result: { ok: true; removed: boolean } };
  'queue/sendNow': { params: { taskId: TaskId; queueId: QueuedMessageId; strategy?: 'steer' | 'interrupt' }; result: QueueSendNowResult };
  'staffing/decide': { params: { taskId: TaskId; proposalSeq: BoardSeq; decision: 'approve' | 'reject'; rows?: StaffingRow[] }; result: { seats: Seat[] } };
  'seat/decideRosterChange': { params: { taskId: TaskId; gateSeq: BoardSeq; decision: 'approve' | 'reject' }; result: RosterChangeDecisionResult };
  'review/decideEscalation': {
    params: { taskId: TaskId; gateSeq: BoardSeq; decision: ReviewEscalationDecision };
    result: { gateSeq: BoardSeq; decision: ReviewEscalationDecision; assignment: Assignment; receiptSeq: BoardSeq };
  };
  'gate/decideQuotaBlocked': { params: { taskId: TaskId; gateSeq: BoardSeq; decision: 'wait' }; result: { gateSeq: BoardSeq; decision: 'wait'; receiptSeq: BoardSeq } };
  'gate/answerAskUser': { params: AnswerAskUserParams; result: AnswerAskUserResult };
  'gate/pauseAskUserTimeout': { params: { taskId: TaskId; gateSeq: BoardSeq }; result: PauseAskUserTimeoutResult };
  'gate/cancelAskUser': { params: { taskId: TaskId; gateSeq: BoardSeq }; result: CancelAskUserResult };
  'seat/retry': { params: { taskId: TaskId; seatId: SeatId }; result: { seat: Seat; requeued: BoardSeq[] } };
  'seat/rename': { params: { taskId: TaskId; seatId: SeatId; handle: string }; result: { seat: Seat; migratedExperiences: number; renamedSeatIds: SeatId[] } };
  'seat/dismiss': { params: { taskId: TaskId; seatId: SeatId; discardUnmergedWork: boolean; cascadeWorkspaceRoster?: boolean }; result: Seat };
  'seat/clearIdleRoster': { params: { taskId: TaskId; seatIds: SeatId[] }; result: ClearIdleRosterResult };
  'seat/setModel': { params: { taskId: TaskId; seatId: SeatId; model: ModelRef }; result: Seat };
  'seat/setPermission': { params: { taskId: TaskId; seatId: SeatId; permission: PermissionProfile; confirmFullAccess?: boolean }; result: Seat };
  'session/interrupt': { params: { taskId: TaskId; seatId: SeatId }; result: { ok: boolean } };
  'session/compact': { params: { taskId: TaskId; seatId: SeatId }; result: { mode: 'native' | 'summary_relay' } };
  'session/reset': { params: { taskId: TaskId; seatId: SeatId }; result: { ok: true } };
  'approval/respond': { params: { approvalId: ApprovalId; decision: ApprovalDecision }; result: ApprovalRequest };
  'approval/respondBatch': { params: { approvalIds: ApprovalId[]; decision: ApprovalDecision }; result: { results: ApprovalBatchItem[] } };
  'merge/preview': { params: { taskId: TaskId }; result: MergePreviewResult };
  'merge/check': { params: { taskId: TaskId; expectedTargetHead: string; expectedCandidateSha: string }; result: { status: 'running' } };
  'merge/apply': { params: { taskId: TaskId; expectedTargetHead: string; expectedCandidateSha: string }; result: MergeApplyResult };
  'delivery/list': { params: { taskId: TaskId }; result: DeliverySummary[] };
  'delivery/diff': { params: { taskId: TaskId; assignmentId: AssignmentId }; result: DeliveryDiffResult };
  'workspace/files': { params: { projectDir: AbsPath; limit?: number }; result: WorkspaceFileEntry[] };
  'git/status': { params: { projectDir: AbsPath }; result: GitWorkspaceStatus };
  'git/commit': { params: { projectDir: AbsPath; message: string; paths?: string[] }; result: { sha: string; branch: string | null; summary: string } };
  'git/revert': { params: { projectDir: AbsPath; path: string; expectedFingerprint?: string }; result: { ok: true } };
  'slash/list': { params: { projectDir?: AbsPath | null; backend?: BackendKind }; result: SlashCommandItem[] };
  'quota/refresh': { params: { backend?: BackendKind }; result: QuotaSnapshot[] };
  'models/list': { params: { backend?: BackendKind }; result: BackendModelList[] };
  'search/query': { params: { query: string; limit?: number }; result: SearchHit[] };
  'talent/list': { params: Record<string, never>; result: TalentCandidate[] };
  'fieldRecord/list': { params: FieldRecordListParams; result: FieldRecord[] };
  'fieldRecord/confirm': { params: { id: FieldRecordId; edits?: Partial<Pick<FieldRecord, 'summary'>> }; result: FieldRecord };
  /** Decide a pending `field_record_batch` gate: per-record items override the default decision; `expectedDrafts` enables optimistic concurrency checking. */
  'fieldRecord/decideBatch': {
    params: {
      taskId: TaskId;
      gateSeq: BoardSeq;
      decision?: FieldRecordBatchDecision;
      items?: FieldRecordBatchItemDecision[];
      expectedDrafts?: ExpectedFieldRecordDraft[];
    };
    result: FieldRecordBatchDecisionResult;
  };
  /** One-click undo / soft-void of L1 records (by id or by whole task); L2 is recomputed and the mirror refreshed. */
  'fieldRecord/revoke': { params: { recordIds?: FieldRecordId[]; taskId?: TaskId; reason?: string }; result: FieldRecordRevokeResult };
  /** User-authored empirical record (evaluator = 'user'); allowed for the lead seat as well. */
  'fieldRecord/userCreate': {
    params: { taskId: TaskId; seatId: SeatId; summary: string; roleCategory?: RoleCategory; confounders?: FieldRecordConfounder[]; segmentId?: string };
    result: FieldRecord;
  };
  'talent/profiles': { params: Record<string, never>; result: TalentProfileListResult };
  'talent/profile': { params: { profileKey: string }; result: ModelProfileDetail };
  'talent/decideProfileProposal': { params: { taskId: TaskId; gateSeq: BoardSeq; decision: 'approve' | 'reject' }; result: ProfileProposalDecisionResult };
  'talent/rollbackProfileRevision': { params: { profileKey: string; rev: number }; result: ProfileRollbackResult };
  /** Resolve a roster.md managed-block conflict: overwrite with the database rendering, or import edited record summaries first. */
  'talent/resolveMirrorConflict': { params: { strategy: 'overwrite' | 'import' }; result: RosterMirrorResolveResult };
  'taskAllowlist/list': { params: { taskId: TaskId }; result: TaskAllowEntry[] };
  'taskAllowlist/revoke': { params: { taskId: TaskId; seatId: SeatId; pattern: string }; result: TaskAllowEntry[] };
  'permissionSettings/get': { params: Record<string, never>; result: PermissionSettings };
  'permissionSettings/set': { params: PermissionSettingsPatch; result: PermissionSettings };
  'permissionSettings/testAi': { params: { apiKey?: string }; result: { ok: boolean; model?: string; error?: string; latencyMs: number } };
  'hiringModels/get': { params: Record<string, never>; result: HiringModelSettings };
  'hiringModels/set': { params: HiringModelSettings; result: HiringModelSettings };
  'subscriptionTiers/get': { params: Record<string, never>; result: SubscriptionTierSettings };
  'subscriptionTiers/set': { params: SubscriptionTierSettings; result: SubscriptionTierSettings };
  'concurrencySettings/get': { params: Record<string, never>; result: ConcurrencySettings };
  'concurrencySettings/set': { params: Partial<ConcurrencySettings>; result: ConcurrencySettings };
  'experience/list': { params: ExperienceListParams; result: ExperienceListResult };
  'experience/get': { params: { id: ExperienceId }; result: ExperienceEntry };
  'experience/create': { params: ExperienceCreateParams; result: ExperienceEntry };
  'experience/update': { params: { id: ExperienceId; patch: ExperienceUpdatePatch }; result: ExperienceEntry };
  'experience/setPinned': { params: { id: ExperienceId; pinned: boolean }; result: ExperienceEntry };
  'experience/setStatus': { params: { id: ExperienceId; status: ExperienceStatus }; result: ExperienceEntry };
  'experience/delete': { params: { id: ExperienceId }; result: { ok: true; id: ExperienceId } };
  'experience/promote': { params: { id: ExperienceId }; result: ExperienceEntry };
  'experience/undo': { params: { taskId: TaskId; seq: BoardSeq }; result: ExperienceUndoResult };
  'experience/cleanup': { params: ExperienceCleanupParams; result: ExperienceCleanupResult };
  'experience/export': { params: ExperienceExportParams; result: ExperienceExportResult };
  // ---- 终端与源码管理 (terminal + git remote) ----
  'terminal/open': { params: { taskId: TaskId; seatId?: SeatId | null; cols?: number; rows?: number }; result: TerminalSession };
  'terminal/list': { params: { taskId?: TaskId }; result: TerminalSession[] };
  'terminal/history': { params: { terminalId: TerminalId }; result: { data: string; startOffset: number; endOffset: number } };
  'terminal/write': { params: { terminalId: TerminalId; data: string }; result: { ok: true } };
  'terminal/resize': { params: { terminalId: TerminalId; cols: number; rows: number }; result: { ok: true } };
  'terminal/close': { params: { terminalId: TerminalId }; result: { ok: true } };
  'git/push': { params: { projectDir: AbsPath; remote?: string }; result: GitPushResult };
  'git/prCreate': { params: { projectDir: AbsPath; title: string; body?: string; base?: string; draft?: boolean }; result: GitPrCreateResult };
  'git/checks': { params: { projectDir: AbsPath }; result: GitChecksResult };
  // ---- 体验补全：文件预览（只读，路径限制在项目目录内）----
  'workspace/readFile': { params: { projectDir: AbsPath; path: string }; result: WorkspaceFilePreview };
  /** 文件面板目录树：只读列出项目内单层目录（path 为空 = 项目根），逐层懒加载，不受 workspace/files 扁平上限约束。 */
  'workspace/listDir': { params: { projectDir: AbsPath; path: string }; result: WorkspaceDirListing };
  'checkpoint/get': { params: TurnCheckpointTarget; result: TurnCheckpointInfo };
  'checkpoint/rollback': {
    params: TurnCheckpointTarget & { mode: CheckpointRollbackMode; confirmed: true; expectedStateToken?: string };
    result: { receiptSeq: BoardSeq };
  };
  'checkpoint/fork': {
    params: TurnCheckpointTarget & { phase: CheckpointPhase };
    result: CreatedTaskSnapshot;
  };
}

export interface WorkspaceDirEntry { name: string; kind: 'dir' | 'file'; sizeBytes?: number }
export interface WorkspaceDirListing { path: string; entries: WorkspaceDirEntry[]; truncated: boolean }

/** 体验补全：文件预览结果。path 为项目内相对路径。 */
export interface WorkspaceFilePreview {
  path: string;
  sizeBytes: number;
  kind: 'text' | 'image' | 'binary' | 'too_large';
  content?: string;
  dataUrl?: string;
}

// ---- 终端与源码管理: contract types (append-only block) ----
export type TerminalId = string;

export interface TerminalSession {
  id: TerminalId;
  taskId: TaskId;
  seatId: SeatId | null;
  cwd: AbsPath;
  shell: string;
  createdAt: number;
  exited: boolean;
  exitCode: number | null;
  /** Current monotonic character cursor at open/list time for seamless history/live stream handoff. */
  endOffset?: number;
}

export interface GitPushResult {
  remote: string;
  branch: string;
  /** True when the branch had no upstream and `-u` was used. */
  setUpstream: boolean;
  output: string;
}

export interface GitPrCreateResult { url: string; output: string }

export type GitCheckBucket = 'pass' | 'fail' | 'pending' | 'skipping' | 'cancel';

export interface GitCheckItem {
  name: string;
  state: string;
  bucket: GitCheckBucket;
  workflow: string | null;
  link: string | null;
}

export type GitChecksResult =
  | { ok: true; branch: string | null; items: GitCheckItem[]; summary: Record<GitCheckBucket, number> }
  | { ok: false; reason: 'gh_missing' | 'not_authenticated' | 'no_pr' | 'failed'; message: string };

export interface ApprovalBatchItem {
  approvalId: ApprovalId;
  ok: boolean;
  approval?: ApprovalRequest;
  skipped?: 'hard_gate' | 'sandbox_escape' | 'network';
  error?: string;
}

export interface TaskAllowEntry {
  seatId: SeatId;
  handle: string;
  pattern: string;
  display: string;
  createdAt: number;
}

export interface AiAutoApprovalSettings {
  enabled: boolean;
  threshold: number;
  hasApiKey: boolean;
  apiKeyHint: string | null;
  apiKeySource: 'stored' | 'env' | 'none';
}

export interface PermissionSettingsPatch {
  sandboxFallback?: Partial<Record<BackendKind, boolean>>;
  projectScripts?: boolean;
  aiAutoApproval?: { enabled?: boolean; threshold?: number; apiKey?: string | null };
}

export interface PermissionSettings {
  sandboxFallback: Partial<Record<BackendKind, boolean>>;
  projectScripts: boolean;
  sandboxAvailable: Partial<Record<BackendKind, boolean>>;
  aiAutoApproval: AiAutoApprovalSettings;
}

/** 招聘可用模型设置（黑名单：记录被取消勾选的 modelId，使新模型默认可用）。 */
export interface HiringModelSettings {
  disabled: Partial<Record<BackendKind, string[]>>;
}

/** 订阅档位（仅作参考信息，不影响调度）。未设置的额度池不出现在 tiers 里。 */
export type SubscriptionTier = '1X' | '5X' | '20X';
export const SUBSCRIPTION_TIERS: readonly SubscriptionTier[] = ['1X', '5X', '20X'];
export interface SubscriptionTierSettings {
  /** key 见 subscriptionTierKey */
  tiers: Record<string, SubscriptionTier>;
}

/** 档位设置的键：每个后端一项；Codex 多账号时按账号（取「账号 N」前缀，不含套餐名）各一项。 */
export function subscriptionTierKey(backend: BackendKind, group: string | null): string {
  if (backend === 'codex' && group) return `codex:${group.split(' · ')[0]!.trim()}`;
  return backend;
}

export const CONCURRENCY_LIMIT_MIN = 1;
export const CONCURRENCY_LIMIT_MAX = 20;
export const DEFAULT_MAX_GLOBAL_CONCURRENT = 4;
export const DEFAULT_MAX_PER_BACKEND_CONCURRENT = 3;

/** 成员并发上限设置（本机持久化，修改后立即生效）。 */
export interface ConcurrencySettings {
  /** 全局同时运行的成员席位上限（不含主控），1–20，默认 4。 */
  maxGlobalConcurrent: number;
  /** 单引擎同时运行的席位上限（成员与跨任务主控各自独立计数），1–20，默认 3。 */
  maxPerBackendConcurrent: number;
}

export interface ComposerDraft {
  taskId: TaskId;
  text: string;
  mentions: DraftMention[];
  focusSeatId: SeatId | null;
  attachments?: DraftAttachment[];
  followUpMode?: FollowUpMode;
}

export type ComposerSendResult =
  | { ok: true; seq: BoardSeq; route: ComposerRoute; delivery?: 'board' | 'steer' }
  | { ok: true; seq: null; route: ComposerRoute; delivery: 'queued'; queued: QueuedMessage }
  | { ok: false; rejections: MentionRejection[] };

export type QueueSendNowResult =
  | { ok: true; outcome: 'dispatched' | 'steered'; seq: BoardSeq }
  | { ok: true; outcome: 'interrupting' | 'pending'; seq: null; item: QueuedMessage };

// Turn checkpoints

export type CheckpointRollbackMode = 'restore_files' | 'keep_changes';

export interface TurnCheckpointTarget {
  taskId: TaskId;
  turnSeq: BoardSeq;
}

export interface TurnCheckpointInfo extends TurnCheckpointTarget {
  seatId: SeatId;
  scope?: 'task' | 'seat';
  before: boolean;
  after: boolean;
  rollbackImpact?: TaskCheckpointRollbackImpact;
  /** Digest of current worktree HEAD & dirty state for optimistic concurrency checks on `checkpoint/rollback`. */
  stateToken?: string;
}

export interface TaskCheckpointRollbackImpact {
  restoreMembers: Pick<Seat, 'id' | 'handle'>[];
  dismissMembers: Pick<Seat, 'id' | 'handle'>[];
  restoreIntegration: boolean;
  /** The lead's file edits in the project directory are outside managed worktree restores. */
  leadUsesProjectDir?: boolean;
  mergedIntoTarget: boolean;
  restoreBlockedReason: string | null;
}
