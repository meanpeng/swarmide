import type { BackendKind, Effort } from './core';
import type { ReviewPanelStats } from './metrics';

export type RoleCategory = 'impl' | 'review' | 'design' | 'verify' | 'debug' | 'lead';
export type MemberRoleCategory = Exclude<RoleCategory, 'lead'>;
export const MEMBER_ROLE_CATEGORIES: readonly MemberRoleCategory[] = ['impl', 'review', 'design', 'verify', 'debug'];
export const ROLE_CATEGORY_LABEL: Readonly<Record<RoleCategory, string>> = {
  impl: '实现',
  review: '审查',
  design: '设计',
  verify: '验证',
  debug: '排障',
  lead: '主控',
};

/** Observed execution, grouped by role and model effort. */
export interface ModelExecutionSlice {
  effort: Effort | null;
  roleCategory: RoleCategory;
  segments: number;
  firstReview: { passed: number; total: number };
  firstReviewByPanel: ReviewPanelStats[];
  qualityReworkRounds: number;
  activeWorkMinutes: number | null;
  output: { tokens: number | null; reportedTurns: number; finishedTurns: number } | null;
}

export interface ModelScorecard {
  profileKey: string;
  backend: BackendKind;
  modelId: string;
  slices: ModelExecutionSlice[];
}
