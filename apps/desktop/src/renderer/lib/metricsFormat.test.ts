import { describe, expect, it } from 'vitest';
import type { ContextUsage, QuotaSnapshot, TokenRate } from '@swarmide/shared';
import {
  formatContextUsage,
  formatQuotaRemaining,
  formatQuotaWindowLabel,
  formatTokenRate,
  summarizeBackendQuota,
  summarizeBackendQuotaPools,
} from './metricsFormat';

describe('metricsFormat (honest metrics contract)', () => {
  const now = Date.now();

  it('formats null, reported, estimated, and unknown-window ContextUsage honestly', () => {
    const mk = (
      usedTokens: number | null,
      windowTokens: number | null,
      usedProvenance: ContextUsage['usedProvenance'],
      windowProvenance: ContextUsage['windowProvenance'],
    ): ContextUsage => ({
      usedTokens,
      windowTokens,
      fraction: usedTokens && windowTokens ? usedTokens / windowTokens : null,
      usedProvenance,
      windowProvenance,
      updatedAt: now,
    });
    expect(formatContextUsage(null)).toMatchObject({ headline: '—', percent: null, isUnknown: true });
    expect(formatContextUsage(mk(58_200, 750_000, 'reported', 'reported'))).toMatchObject({
      headline: '已使用 8%',
      detail: '58.2k / 750k',
      percent: 8,
      isEstimated: false,
      isUnknown: false,
    });
    const est = formatContextUsage(mk(27_504, 258_400, 'estimated', 'reported'));
    expect(est).toMatchObject({ headline: '≈ 已使用 11%', isEstimated: true });
    expect(est.detail).toContain('≈');
    const unk = formatContextUsage(mk(12_000, null, 'reported', 'unknown'));
    expect(unk).toMatchObject({ headline: '窗口未知', percent: null, isUnknown: true });
    expect(unk.headline).not.toContain('0%');
  });

  it('formats live, estimated, turn_avg, and unknown TokenRate honestly', () => {
    const cases: [TokenRate | null, Record<string, unknown>][] = [
      [
        { tokensPerSecond: 64.2, basis: 'live', provenance: 'reported', updatedAt: now },
        { text: '64 Token/s', isUnknown: false, isEstimated: false },
      ],
      [
        { tokensPerSecond: 51.4, basis: 'live', provenance: 'estimated', updatedAt: now },
        { text: '≈ 51 Token/s', isEstimated: true, basisLabel: '实时估算' },
      ],
      [
        { tokensPerSecond: 38.6, basis: 'turn_avg', provenance: 'reported', updatedAt: now },
        { text: '39 Token/s', basisLabel: '回合均速' },
      ],
      [
        { tokensPerSecond: null, basis: 'unknown', provenance: 'unknown', updatedAt: now },
        { text: '—', isUnknown: true },
      ],
      [null, { text: '—' }],
    ];
    for (const [rate, expected] of cases) expect(formatTokenRate(rate)).toMatchObject(expected);
  });

  it('marks estimated quota with ≈ and preserves agy multi-group pools without flattening (B13)', () => {
    const win = { name: 'five_hour', windowMinutes: 300, usedFraction: 0.4, resetsAt: now + 3600_000, status: 'allowed' as const };
    expect([formatQuotaRemaining(win, 'reported'), formatQuotaRemaining(win, 'estimated'), formatQuotaRemaining(win, 'unknown')]).toEqual([
      '剩余 60%',
      '≈ 剩余 60%',
      '未知',
    ]);

    const agySnaps: QuotaSnapshot[] = [
      {
        backend: 'antigravity',
        group: 'Gemini Models',
        plan: 'Google AI Ultra',
        provenance: 'reported',
        fetchedAt: now,
        windows: [{ name: 'gemini-5h', windowMinutes: 300, usedFraction: 0.15, resetsAt: null, status: 'allowed' }],
      },
      {
        backend: 'antigravity',
        group: 'Claude and GPT models',
        plan: 'Google AI Ultra',
        provenance: 'reported',
        fetchedAt: now,
        windows: [{ name: '3p-5h', windowMinutes: 300, usedFraction: 1, resetsAt: now + 1800_000, status: 'exhausted' }],
      },
    ];
    expect(summarizeBackendQuotaPools(agySnaps, 'antigravity').map((p) => p.status)).toEqual(['allowed', 'exhausted']);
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
    for (const [name, mins, expected] of [
      ['primary', 60, '1 小时窗口'],
      ['primary', null, '主窗口（时长未知）'],
      ['primary', 300, '5 小时窗口'],
      ['secondary', 10080, '7 天窗口'],
    ] as const) {
      expect(mk(name, mins)).toBe(expected);
    }
    expect(mk('primary', null)).not.toContain('5 小时');
  });
});
