import type { BackendKind, Effort } from '@swarmide/shared';
import { canonicalModelId } from './model-keys';

/** Relative cost band only (no prices). Unknown / aggregated routes stay `未知` on purpose. */
export type CostTier = '极低' | '低' | '中' | '中偏高' | '高' | '很高' | '未知';

interface CostRule { backends: readonly BackendKind[]; match: RegExp; tier: CostTier }

/** Claude family ids/aliases: `sonnet`, `claude-sonnet-5-5`, `claude-opus-4-6-20260101`; slash routes (`claude/…`) never match. */
const claudeFamily = (family: string) => new RegExp(`^(?:claude-)?${family}(?:-\\d+(?:[-.]\\d+)*)?$`);

/** Single source of truth for relative cost tiers; first matching rule wins, ids are effort-free and lowercased. */
export const MODEL_COST_RULES: readonly CostRule[] = [
  { backends: ['claude-code', 'antigravity'], match: claudeFamily('haiku'), tier: '极低' },
  { backends: ['claude-code', 'antigravity'], match: claudeFamily('sonnet'), tier: '中' },
  { backends: ['claude-code', 'antigravity'], match: claudeFamily('opus'), tier: '高' },
  { backends: ['antigravity'], match: /^gemini-4-hydrogen$/, tier: '低' },
  { backends: ['antigravity'], match: /^gemini-4-neon$/, tier: '中偏高' },
  { backends: ['codex'], match: /^gpt-6\.2-sol$/, tier: '中' },
  { backends: ['codex'], match: /^gpt-6\.2-astra$/, tier: '很高' },
];

const EFFORT_LADDER: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export function costTierOf(backend: BackendKind, modelId: string): CostTier {
  const id = canonicalModelId(modelId);
  return MODEL_COST_RULES.find((r) => r.backends.includes(backend) && r.match.test(id))?.tier ?? '未知';
}

/** Pick a neutral lower-middle starting effort from what a model declares (zero model-name hardcoding). */
export function defaultEffortFor(efforts: readonly Effort[]): Effort | null {
  if (efforts.length === 0) return null;
  if (efforts.includes('medium')) return 'medium';
  if (efforts.includes('low')) return 'low';
  return efforts[0] ?? null;
}

/** Return the next higher effort tier above `current`, or null when already at/above high or unsupported. */
export function nextHigherEffort(current: Effort | null, efforts?: readonly Effort[]): Effort | null {
  if (!current || (current !== 'low' && current !== 'medium')) return null;
  const idx = EFFORT_LADDER.indexOf(current);
  const candidates = EFFORT_LADDER.slice(idx + 1);
  if (!efforts || efforts.length === 0) return candidates[0] ?? null;
  return candidates.find((e) => efforts.includes(e)) ?? null;
}
