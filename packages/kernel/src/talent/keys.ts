import type { CandidateId, RoleCategory, Seat } from '@swarmide/shared';
import { sha256 } from '../util/ids';
export { canonicalModelId, extractEffortSuffix, parseProfileKey, profileKeyOf } from '../util/model-keys';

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
