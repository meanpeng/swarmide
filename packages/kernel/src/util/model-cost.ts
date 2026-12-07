import type { BackendKind } from '@swarmide/shared';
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

export function costTierOf(backend: BackendKind, modelId: string): CostTier {
  const id = canonicalModelId(modelId);
  return MODEL_COST_RULES.find((r) => r.backends.includes(backend) && r.match.test(id))?.tier ?? '未知';
}
