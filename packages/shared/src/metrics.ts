import type { BackendKind, EpochMs } from './core';

export type Provenance = 'reported' | 'estimated' | 'unknown';

export interface ContextUsage {
  usedTokens: number | null; windowTokens: number | null; fraction: number | null;
  usedProvenance: Provenance; windowProvenance: Provenance; updatedAt: EpochMs;
}

export interface TokenRate {
  tokensPerSecond: number | null; basis: 'live' | 'turn_avg' | 'unknown';
  provenance: Provenance; updatedAt: EpochMs;
}

export const LIVE_TOKEN_RATE_WINDOW_MS = 3000;

export interface InputCacheUsage {
  inputTokens: number;
  cachedInputTokens: number;
}

export interface TokenTotals {
  inputTokens: number | null; cachedInputTokens: number | null; cacheWriteTokens: number | null;
  outputTokens: number | null; reasoningTokens: number | null;
}

export interface QuotaWindow {
  name: string; windowMinutes: number | null; usedFraction: number | null;
  resetsAt: EpochMs | null; status: 'allowed' | 'warning' | 'exhausted' | 'unknown';
}

export interface QuotaSnapshot {
  backend: BackendKind; group: string | null; plan: string | null;
  windows: QuotaWindow[]; provenance: Provenance; fetchedAt: EpochMs;
}
