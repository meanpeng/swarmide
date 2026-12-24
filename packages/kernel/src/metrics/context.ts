import type { BackendKind, ContextUsage, InputCacheUsage, Provenance, QuotaSnapshot, QuotaWindow, TokenTotals } from '@swarmide/shared';

/** Build a ContextUsage. `fraction` only exists when both sides are known (never a fabricated 0). */
export function contextUsage(
  used: number | null | undefined,
  window: number | null | undefined,
  usedProv: Provenance,
  windowProv: Provenance,
  at: number,
): ContextUsage {
  const u = typeof used === 'number' && Number.isFinite(used) && used >= 0 ? used : null;
  const w = typeof window === 'number' && Number.isFinite(window) && window > 0 ? window : null;
  return {
    usedTokens: u,
    windowTokens: w,
    fraction: u !== null && w !== null ? u / w : null,
    usedProvenance: u === null ? 'unknown' : usedProv,
    windowProvenance: w === null ? 'unknown' : windowProv,
    updatedAt: at,
  };
}

export function inputCacheUsage(backend: BackendKind, totals: TokenTotals): InputCacheUsage | null {
  const { inputTokens, cachedInputTokens, cacheWriteTokens } = totals;
  if (inputTokens === null || cachedInputTokens === null || inputTokens < 0 || cachedInputTokens < 0) return null;
  // Codex includes cached tokens in inputTokens. Claude and agy report cache counts separately.
  const totalInput = backend === 'codex' ? inputTokens : inputTokens + cachedInputTokens + (cacheWriteTokens ?? 0);
  if (!Number.isSafeInteger(totalInput) || !Number.isSafeInteger(cachedInputTokens) || totalInput <= 0 || cachedInputTokens > totalInput)
    return null;
  return { inputTokens: totalInput, cachedInputTokens };
}

export function emptyTotals(): TokenTotals {
  return { inputTokens: null, cachedInputTokens: null, cacheWriteTokens: null, outputTokens: null, reasoningTokens: null };
}

export function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

export function quotaStatus(usedFraction: number | null, explicit?: string | null): QuotaWindow['status'] {
  if (explicit === 'rejected' || explicit === 'exhausted') return 'exhausted';
  if (usedFraction === null) return explicit === 'allowed' ? 'allowed' : explicit === 'allowed_warning' ? 'warning' : 'unknown';
  if (usedFraction >= 1) return 'exhausted';
  if (usedFraction >= 0.9 || explicit === 'allowed_warning') return 'warning';
  return 'allowed';
}

export function isExhausted(s: QuotaSnapshot): boolean {
  return s.windows.some((w) => w.status === 'exhausted');
}

/** Live updates are sparse: what an update leaves out keeps its last known value. */
export function mergeQuota(last: QuotaSnapshot | undefined, next: QuotaSnapshot): QuotaSnapshot {
  if (!last) return next;
  const kept = last.windows.filter((w) => !next.windows.some((n) => n.name === w.name));
  return { ...next, plan: next.plan ?? last.plan, windows: [...next.windows, ...kept].sort((a, b) => a.name.localeCompare(b.name)) };
}
