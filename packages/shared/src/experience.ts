import type { AbsPath, BackendKind, BoardSeq, EpochMs, ExperienceId, SeatId, TaskId } from './core';

export type ExperienceScope = 'shared' | 'seat';
export type ExperienceCategory = 'convention' | 'pitfall' | 'playbook' | 'preference';
export type ExperienceStatus = 'active' | 'expired';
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
  SHARED_PROMPT_LIMIT: 25,
  SEAT_PROMPT_LIMIT: 40,
  MAX_WRITES_PER_TURN: 3,
  CLEANUP_THRESHOLD_PER_SCOPE: 40,
} as const;

export interface ExperienceEntry {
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
  hitCount: number;
  createdAt: EpochMs;
  updatedAt: EpochMs;
}

export interface ExperienceSnapshot {
  scope: ExperienceScope;
  seatHandle: string | null;
  category: ExperienceCategory;
  title: string;
  detail: string;
  paths: string[];
  status: ExperienceStatus;
  pinned: boolean;
}

export interface ExperienceSystemEventPayload {
  type: 'experience_recorded';
  action: 'created' | 'updated' | 'expired';
  entryId: ExperienceId;
  projectDir: AbsPath;
  scope: ExperienceScope;
  seatHandle: string | null;
  category: ExperienceCategory;
  title: string;
  before?: ExperienceSnapshot | null;
  undone?: boolean;
  undoneAt?: EpochMs;
  actorSeatId: SeatId;
  actorHandle: string;
}

export interface ExperienceRecalledItem {
  id: ExperienceId;
  scope: ExperienceScope;
  seatHandle: string | null;
  category: ExperienceCategory;
  title: string;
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

export interface ExperienceCreateParams {
  projectDir: AbsPath;
  scope: ExperienceScope;
  seatHandle?: string | null;
  category: ExperienceCategory;
  title: string;
  detail: string;
  paths?: string[];
  pinned?: boolean;
  sourceTaskId?: TaskId | null;
  sourceSeatHandle?: string | null;
}

export interface ExperienceUpdatePatch {
  category?: ExperienceCategory;
  title?: string;
  detail?: string;
  paths?: string[];
  pinned?: boolean;
  status?: ExperienceStatus;
}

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
