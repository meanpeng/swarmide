import assert from 'node:assert/strict';
import test from 'node:test';
import type { Effort, ModelProfileSummary, ProfileSliceMetrics, RoleCategory } from '@swarmide/shared';
import { compactCheckResourcesBackend } from '../src/orchestrator/mcp-compact';
import { COMPACT_PROFILE_MAX_CHARS, compactProfileLine } from '../src/talent/profiles';
import { costTierOf } from '../src/util/model-cost';

const slice = (effort: Effort | null, roleCategory: RoleCategory, o: Partial<ProfileSliceMetrics> = {}): ProfileSliceMetrics => ({
  effort, roleCategory, records: 1, distinctTasks: 1, mixedExcluded: 0, deliveries: 0, firstPassDeliveries: 0, reworkDeliveries: 0,
  qualityReworkRounds: 0, blockersRaised: 0, blockersUpheld: 0, blockersWaived: 0, verdictsGiven: 0, activeWorkMinutes: null, ...o,
});
const summary = (slices: ProfileSliceMetrics[]): ModelProfileSummary => ({
  profileKey: 'codex::gpt-6.2-sol', backend: 'codex', canonicalModelId: 'gpt-6.2-sol', confidence: 'medium',
  totals: { records: slices.reduce((a, s) => a + s.records, 0), distinctTasks: 3, distinctProjects: 1, mixedExcluded: 0 },
  slices, claims: [], prior: null, latestRev: 1, updatedAt: 1,
});

test('costTierOf maps known ids and aliases per backend, unknown/aggregated routes stay 未知', () => {
  assert.equal(costTierOf('claude-code', 'claude-haiku-5-5'), '极低');
  assert.equal(costTierOf('claude-code', 'haiku'), '极低');
  assert.equal(costTierOf('claude-code', 'claude-sonnet-5-5'), '中');
  assert.equal(costTierOf('claude-code', 'sonnet-high'), '中');
  assert.equal(costTierOf('claude-code', 'claude-opus-4-6-20260101'), '高');
  assert.equal(costTierOf('antigravity', 'claude-opus-5-5'), '高');
  assert.equal(costTierOf('antigravity', 'gemini-4-hydrogen'), '低');
  assert.equal(costTierOf('antigravity', 'gemini-4-neon-high'), '中偏高');
  assert.equal(costTierOf('codex', 'gpt-6.2-sol'), '中');
  assert.equal(costTierOf('codex', 'gpt-6.2-astra-xhigh'), '很高');
  for (const [b, id] of [['claude-code', 'claude/sonnet'], ['antigravity', 'gemini/neon'], ['antigravity', 'auto/best'], ['codex', 'deepseek/v4'], ['codex', 'gpt-6.2-neon'], ['claude-code', 'my-sonnet-fork'], ['codex', 'sonnet']] as const) {
    assert.equal(costTierOf(b, id), '未知', `${b}:${id}`);
  }
});

test('compactCheckResourcesBackend always carries costTier without profiles', () => {
  const out = compactCheckResourcesBackend({
    backend: 'antigravity', quotas: [], tiers: {}, recentlyQuotaBlocked: false,
    models: [{ modelId: 'gemini-4-hydrogen', label: 'H', efforts: ['low'], isDefault: true }, { modelId: 'auto/x', label: 'x', efforts: [], isDefault: false }],
  });
  assert.deepEqual(out.models.map((m) => m.costTier), ['低', '未知']);
});

test('compactProfileLine shows tiers separately with role-applicable ratios (waived deducted)', () => {
  const line = compactProfileLine(summary([
    slice('high', 'impl', { records: 3, reworkDeliveries: 3, firstPassDeliveries: 2 }),
    slice('high', 'review', { records: 2, blockersRaised: 4, blockersWaived: 1, blockersUpheld: 2 }),
    slice('low', 'impl', { records: 1 }),
    slice(null, 'impl', { records: 1, reworkDeliveries: 1, firstPassDeliveries: 1 }),
  ]));
  assert.match(line, /high×5 实现过2\/3 审查阻2\/3/);
  assert.match(line, /low×1 实现/);
  assert.match(line, /档未知×1 实现过1\/1/);
  assert.ok([...line].length <= COMPACT_PROFILE_MAX_CHARS);
});

test('compactProfileLine truncates by priority and points to talent_profile_get', () => {
  const efforts: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
  const roles: RoleCategory[] = ['impl', 'review', 'design'];
  const slices = efforts.flatMap((e, i) => roles.map((r) => slice(e, r, { records: 9 - i, reworkDeliveries: 12, firstPassDeliveries: 10, blockersRaised: 12, blockersUpheld: 11 })));
  const line = compactProfileLine(summary(slices));
  assert.ok([...line].length <= COMPACT_PROFILE_MAX_CHARS, line);
  assert.match(line, /略\d档→talent_profile_get/);
  assert.match(line, /^实测/);
});

test('full-tier sample check_resources models stay within response budget', () => {
  const efforts: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
  const slices = efforts.flatMap((e) => (['impl', 'review'] as RoleCategory[]).map((r) => slice(e, r, { records: 4, reworkDeliveries: 6, firstPassDeliveries: 5, blockersRaised: 6, blockersUpheld: 5 })));
  const profile = compactProfileLine(summary(slices));
  const ids = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'];
  const out = compactCheckResourcesBackend({
    backend: 'claude-code', quotas: [], tiers: {}, recentlyQuotaBlocked: false,
    models: ids.map((modelId, i) => ({ modelId, label: modelId, efforts, isDefault: i === 1 })),
  });
  const models = out.models.map((m) => ({ ...m, profile }));
  assert.ok([...profile].length <= COMPACT_PROFILE_MAX_CHARS);
  // 3 models per backend × 3 backends, each with full efforts + costTier + 110-char profile.
  assert.ok(JSON.stringify(models).length * 3 < 3500, `size ${JSON.stringify(models).length * 3}`);
});
