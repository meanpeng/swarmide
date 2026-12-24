import type { BackendKind, EpochMs, ModelRef } from './core';

export type Provenance = 'reported' | 'estimated' | 'unknown';

export interface ContextUsage {
  usedTokens: number | null;
  windowTokens: number | null;
  fraction: number | null;
  usedProvenance: Provenance;
  windowProvenance: Provenance;
  updatedAt: EpochMs;
}

export interface TokenRate {
  tokensPerSecond: number | null;
  basis: 'live' | 'turn_avg' | 'unknown';
  provenance: Provenance;
  updatedAt: EpochMs;
}

export const LIVE_TOKEN_RATE_WINDOW_MS = 3000;

export interface InputCacheUsage {
  inputTokens: number;
  cachedInputTokens: number;
}

export interface TokenTotals {
  inputTokens: number | null;
  cachedInputTokens: number | null;
  cacheWriteTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
}

export interface QuotaWindow {
  name: string;
  windowMinutes: number | null;
  usedFraction: number | null;
  resetsAt: EpochMs | null;
  status: 'allowed' | 'warning' | 'exhausted' | 'unknown';
}

export interface QuotaSnapshot {
  backend: BackendKind;
  group: string | null;
  plan: string | null;
  /** Set only when a backend has several accounts: whether new turns run on this one. */
  current?: boolean;
  windows: QuotaWindow[];
  provenance: Provenance;
  fetchedAt: EpochMs;
}

export interface ReviewPanelStats {
  /** One entry per reviewer who returned a verdict. A missing model remains unknown. */
  reviewers: Array<ModelRef | null>;
  /** Assigned reviewers who had not returned a verdict when the result was observed. */
  missingVerdicts: number;
  passed: number;
  total: number;
}

/** Task-level observations. Ratios are expressed as counts so missing data stays visible. */
export interface TaskMetrics {
  firstReview: { passed: number; total: number };
  firstReviewByPanel: ReviewPanelStats[];
  acceptedDeliveries: number;
  /** Keep backend token counts separate; tokenization and usage reporting differ. */
  outputByBackend: Partial<Record<BackendKind, { tokens: number | null; reportedTurns: number; finishedTurns: number }>>;
  mcpCalls: { total: number; knowledgeReads: number; knowledgeWrites: number };
  recalledEntries: number;
}
