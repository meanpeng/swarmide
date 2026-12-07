import type { BackendKind, Effort } from '@swarmide/shared';

const EFFORT_SUFFIX = /-(none|low|medium|high|xhigh|max|ultra)$/i;

/** Effort-free model id used for the résumé card (`gemini-4-neon-high` → `gemini-4-neon`). */
export function canonicalModelId(modelId: string): string {
  let id = modelId.trim().toLowerCase();
  while (EFFORT_SUFFIX.test(id)) id = id.replace(EFFORT_SUFFIX, '');
  return id || modelId.trim().toLowerCase();
}

export function extractEffortSuffix(modelId: string): Effort | null {
  const m = EFFORT_SUFFIX.exec(modelId.trim());
  return m ? (m[1]!.toLowerCase() as Effort) : null;
}

export const profileKeyOf = (backend: BackendKind, modelId: string): string => `${backend}::${canonicalModelId(modelId)}`;

export function parseProfileKey(key: string): { backend: BackendKind; canonicalModelId: string } | null {
  const m = /^(claude-code|codex|antigravity)::(.+)$/.exec(key.trim());
  return m ? { backend: m[1] as BackendKind, canonicalModelId: m[2]! } : null;
}
