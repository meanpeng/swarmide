import type { BackendKind, CandidateId, Effort, RoleCategory, Seat } from '@swarmide/shared';
import { sha256 } from '../util/ids';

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

/** Default role category from the seat's charter; the lead may override it per record. */
export function roleCategoryOf(seat: Pick<Seat, 'role' | 'access' | 'handle' | 'charter'>): RoleCategory {
  if (seat.role === 'lead') return 'lead';
  const text = `${seat.handle} ${seat.charter.responsibility}`.toLowerCase();
  if (/审查|审核|评审|review|audit/.test(text)) return 'review';
  if (/验证|测试|验收|\bqa\b|test|verify/.test(text)) return 'verify';
  if (/排障|调试|故障|debug|triage/.test(text)) return 'debug';
  if (/设计|架构|方案|调研|研究|design|architect|research/.test(text)) return 'design';
  return seat.access === 'write' ? 'impl' : 'review';
}

export const shortHash = (value: string, len = 6): string => sha256(value).slice(0, len);

export const candidateIdFromAnchor = (anchor: string): CandidateId => `cand_${sha256(anchor).slice(0, 12)}` as CandidateId;
