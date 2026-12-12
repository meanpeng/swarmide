import type { AbsPath, BackendKind, BoardSeq, EpochMs, ExperienceId, MemberId, SeatId, TaskId } from './core';

export type ExperienceScope = 'shared' | 'seat';
export type ExperienceCategory = 'convention' | 'pitfall' | 'playbook' | 'preference';
export type ExperienceStatus = 'pending' | 'active' | 'expired';
export type ExperienceMutationAction = 'created' | 'updated' | 'expired' | 'restored' | 'promoted' | 'deleted';

export const EXPERIENCE_CATEGORY_LABEL: Readonly<Record<ExperienceCategory, string>> = {
  convention: '项目约定',
  pitfall: '踩坑教训',
  playbook: '操作套路',
  preference: '用户偏好',
};

export const EXPERIENCE_LIMITS = {
  TITLE_MAX_LEN: 60,
  DETAIL_MAX_LEN: 600,
  MAX_PATHS: 10,
  MAX_WRITES_PER_TURN: 3,
  LEAD_MAX_UPDATES_PER_TURN: 10,
  CLEANUP_THRESHOLD_PER_SCOPE: 40,
} as const;

export interface ExperienceEntry {
  memberId?: MemberId | null;
  id: ExperienceId;
  projectDir: AbsPath;
  scope: ExperienceScope;
  seatHandle: string | null;
  category: ExperienceCategory;
  title: string;
  detail: string;
  paths: string[];
  status: ExperienceStatus;
  pinned: boolean;
  sourceTaskId: TaskId | null;
  sourceSeatHandle: string | null;
  sourceModelId: string | null;
  sourceBackend: BackendKind | null;
  /** Successful explicit opens through experience_get. Automatic recalls are recorded as board events. */
  hitCount: number;
  createdAt: EpochMs;
  updatedAt: EpochMs;
}

export interface ExperienceSnapshot extends Pick<
  ExperienceEntry,
  'memberId' | 'scope' | 'seatHandle' | 'category' | 'title' | 'detail' | 'paths' | 'status' | 'pinned'
> {}

export interface ExperienceSystemEventPayload extends Pick<ExperienceEntry, 'projectDir' | 'scope' | 'seatHandle' | 'category' | 'title'> {
  type: 'experience_recorded';
  action: 'created' | 'updated' | 'expired';
  entryId: ExperienceId;
  memberId: MemberId | null;
  pendingApproval?: true;
  undone?: boolean;
  undoneAt?: EpochMs;
  actorSeatId: SeatId;
  actorHandle: string;
}

export interface ExperienceRecalledItem extends Pick<ExperienceEntry, 'id' | 'scope' | 'seatHandle' | 'category' | 'title'> {
  matchedBy: 'path' | 'fts';
}

export interface ExperienceRecalledEventPayload {
  type: 'experience_recalled';
  projectDir: AbsPath;
  seatId: SeatId;
  seatHandle: string;
  turnId: string | null;
  entries: ExperienceRecalledItem[];
}

export interface ExperienceScopeAlert {
  scope: ExperienceScope;
  seatHandle: string | null;
  activeCount: number;
  threshold: number;
}

export interface ExperienceListParams {
  projectDir: AbsPath;
  scope?: ExperienceScope;
  seatHandle?: string | null;
  memberId?: MemberId | null;
  status?: ExperienceStatus | 'all';
  category?: ExperienceCategory;
  query?: string;
  limit?: number;
  offset?: number;
}

export interface ExperienceListResult {
  projectDir: AbsPath;
  mirrorDir: AbsPath;
  entries: ExperienceEntry[];
  seatHandles: string[];
  overThreshold: ExperienceScopeAlert[];
  totalCount?: number;
  hasMore?: boolean;
}

export interface ExperienceCreateParams extends Pick<ExperienceEntry, 'projectDir' | 'scope' | 'category' | 'title' | 'detail'> {
  seatHandle?: string | null;
  paths?: string[];
  pinned?: boolean;
  sourceTaskId?: TaskId | null;
  sourceSeatHandle?: string | null;
}

export interface ExperienceUpdatePatch extends Partial<
  Pick<ExperienceEntry, 'category' | 'title' | 'detail' | 'paths' | 'pinned' | 'status'>
> {}

export interface ExperienceUndoResult {
  ok: true;
  undone: boolean;
  entryId: ExperienceId;
  action: 'deleted' | 'restored' | 'already_undone';
  entry: ExperienceEntry | null;
  seq: BoardSeq;
}

export interface ExperienceCleanupAction {
  kind: 'merge_duplicate' | 'prune_expired';
  keepId: ExperienceId | null;
  keepTitle: string | null;
  removeIds: ExperienceId[];
  removeTitles: string[];
  reason: string;
}

export interface ExperienceCleanupParams {
  projectDir: AbsPath;
  scope?: ExperienceScope;
  seatHandle?: string | null;
  dryRun?: boolean;
  pruneExpiredOlderThanDays?: number;
  expectedPlanToken?: string;
}

export interface ExperienceCleanupResult {
  projectDir: AbsPath;
  dryRun: boolean;
  mergedCount: number;
  prunedExpiredCount: number;
  protectedPinnedCount: number;
  actions: ExperienceCleanupAction[];
  planToken?: string;
}

export interface ExperienceExportParams {
  projectDir: AbsPath;
  targetSubdir?: string;
}

export interface ExperienceExportResult {
  projectDir: AbsPath;
  exportDir: AbsPath;
  relativeDir: string;
  files: string[];
  exportedEntries: number;
}

export interface ExperienceUpdatedEvent {
  projectDir: AbsPath;
  reason: ExperienceMutationAction | 'undo' | 'cleanup';
  entryId?: ExperienceId;
  scope?: ExperienceScope;
  seatHandle?: string | null;
}
