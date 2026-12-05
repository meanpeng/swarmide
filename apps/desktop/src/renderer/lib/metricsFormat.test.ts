import { describe, expect, it } from 'vitest';
import type { ContextUsage, QuotaSnapshot, TokenRate } from '@swarmide/shared';
import {
  formatContextUsage, formatQuotaRemaining, formatQuotaWindowLabel,
  formatTokenRate, summarizeBackendQuota, summarizeBackendQuotaPools,
} from './metricsFormat';

describe('metricsFormat (honest metrics contract)', () => {
  it('formats null, reported, estimated, and unknown-window ContextUsage honestly', () => {
    expect(formatContextUsage(null)).toMatchObject({ headline: '—', percent: null, isUnknown: true });

    const reported: ContextUsage = { usedTokens: 58_200, windowTokens: 750_000, fraction: 58_200 / 750_000, usedProvenance: 'reported', windowProvenance: 'reported', updatedAt: Date.now() };
    expect(formatContextUsage(reported)).toMatchObject({ headline: '已使用 8%', detail: '58.2k / 750k', percent: 8, isEstimated: false, isUnknown: false });

    const estimated: ContextUsage = { usedTokens: 27_504, windowTokens: 258_400, fraction: 27_504 / 258_400, usedProvenance: 'estimated', windowProvenance: 'reported', updatedAt: Date.now() };
    const estRes = formatContextUsage(estimated);
    expect(estRes).toMatchObject({ headline: '≈ 已使用 11%', isEstimated: true });
    expect(estRes.detail).toContain('≈');

    const unknownWin: ContextUsage = { usedTokens: 12_000, windowTokens: null, fraction: null, usedProvenance: 'reported', windowProvenance: 'unknown', updatedAt: Date.now() };
    const unkRes = formatContextUsage(unknownWin);
    expect(unkRes).toMatchObject({ headline: '窗口未知', percent: null, isUnknown: true });
    expect(unkRes.headline).not.toContain('0%');
  });

  it('formats live, estimated, turn_avg, and unknown TokenRate honestly', () => {
    const now = Date.now();
    expect(formatTokenRate({ tokensPerSecond: 64.2, basis: 'live', provenance: 'reported', updatedAt: now } as TokenRate)).toMatchObject({ text: '64 Token/s', isUnknown: false, isEstimated: false });
    expect(formatTokenRate({ tokensPerSecond: 51.4, basis: 'live', provenance: 'estimated', updatedAt: now } as TokenRate)).toMatchObject({ text: '≈ 51 Token/s', isEstimated: true, basisLabel: '实时估算' });
    expect(formatTokenRate({ tokensPerSecond: 38.6, basis: 'turn_avg', provenance: 'reported', updatedAt: now } as TokenRate)).toMatchObject({ text: '39 Token/s', basisLabel: '回合均速' });
    expect(formatTokenRate({ tokensPerSecond: null, basis: 'unknown', provenance: 'unknown', updatedAt: now } as TokenRate)).toMatchObject({ text: '—', isUnknown: true });
    expect(formatTokenRate(null).text).toBe('—');
  });

  it('marks estimated quota with ≈ and preserves agy multi-group pools without flattening (B13)', () => {
    const win = { name: 'five_hour', windowMinutes: 300, usedFraction: 0.4, resetsAt: Date.now() + 3600_000, status: 'allowed' as const };
    expect(formatQuotaRemaining(win, 'reported')).toBe('剩余 60%');
    expect(formatQuotaRemaining(win, 'estimated')).toBe('≈ 剩余 60%');
    expect(formatQuotaRemaining(win, 'unknown')).toBe('未知');

    const agySnaps: QuotaSnapshot[] = [
      { backend: 'antigravity', group: 'Gemini Models', plan: 'Google AI Ultra', provenance: 'reported', fetchedAt: Date.now(), windows: [{ name: 'gemini-5h', windowMinutes: 300, usedFraction: 0.15, resetsAt: null, status: 'allowed' }] },
      { backend: 'antigravity', group: 'Claude and GPT models', plan: 'Google AI Ultra', provenance: 'reported', fetchedAt: Date.now(), windows: [{ name: '3p-5h', windowMinutes: 300, usedFraction: 1, resetsAt: Date.now() + 1800_000, status: 'exhausted' }] },
    ];
    const pools = summarizeBackendQuotaPools(agySnaps, 'antigravity');
    expect(pools.map((p) => p.status)).toEqual(['allowed', 'exhausted']);

    const combined = summarizeBackendQuota(agySnaps, 'antigravity');
    expect(combined.status).not.toBe('exhausted');
    expect(combined.label).toContain('Gemini Models');
    expect(combined.label).toContain('Claude and GPT models');
    expect(summarizeBackendQuota(agySnaps, 'antigravity', 'gemini-4-neon-high').status).toBe('allowed');
    expect(summarizeBackendQuota(agySnaps, 'antigravity', 'claude-opus-5-5').status).toBe('exhausted');
  });

  it('B13: formatQuotaWindowLabel strictly honors windowMinutes and never fabricates 5h', () => {
    const mk = (name: string, windowMinutes: number | null) =>
      formatQuotaWindowLabel({ name, windowMinutes, usedFraction: 0.2, resetsAt: null, status: 'allowed' });
    expect(mk('primary', 60)).toBe('1 小时窗口');
    expect(mk('primary', null)).toBe('主窗口（时长未知）');
    expect(mk('primary', null)).not.toContain('5 小时');
    expect(mk('primary', 300)).toBe('5 小时窗口');
    expect(mk('secondary', 10080)).toBe('7 天窗口');
  });
});
