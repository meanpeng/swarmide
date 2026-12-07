import type {
  CandidateId, FieldRecord, FieldRecordConfounder, FieldRecordEvaluator, FieldRecordId, FieldRecordStatus, ModelSegment, RoleCategory, Seat, Task,
} from '@swarmide/shared';
import { FIELD_RECORD_CONFOUNDERS, PROFILE_LIMITS, ROLE_CATEGORIES, ROLE_CATEGORY_LABEL } from '@swarmide/shared';
import type { FieldRecordInsert } from '../db/talent-repo';
import type { Store } from '../db/store';
import { KernelError } from '../errors';
import { normalizeProjectDir } from '../experience/similarity';
import { newId } from '../util/ids';
import { checkProfileText } from './guard';
import { candidateIdFromAnchor, canonicalModelId, roleCategoryOf, shortHash } from './keys';
import { computeSegmentMetrics, ensureSegments, type ActiveTurnSpanRef } from './metrics';

export interface BuildRecordInput {
  task: Task;
  seat: Seat;
  summary: string;
  evaluator: FieldRecordEvaluator;
  status: FieldRecordStatus;
  segmentId?: string | null;
  roleCategory?: unknown;
  confounders?: unknown;
  /** When true (lead writes), reject segments that have no substantive work yet. */
  requireSubstantive?: boolean;
  /** Live span currently active in this process's TurnStream for `seat`, if any. */
  activeSpan?: ActiveTurnSpanRef | null;
  now: number;
}

export function parseRoleCategory(raw: unknown): RoleCategory | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string' || !(ROLE_CATEGORIES as readonly string[]).includes(raw)) {
    throw new KernelError('bad_request', `无效的 roleCategory：${String(raw)}（可选 ${ROLE_CATEGORIES.join(' / ')}）`);
  }
  return raw as RoleCategory;
}

export function parseConfounders(raw: unknown): FieldRecordConfounder[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new KernelError('bad_request', 'confounders 必须是数组');
  const out = new Set<FieldRecordConfounder>();
  for (const c of raw) {
    if (typeof c !== 'string' || !(FIELD_RECORD_CONFOUNDERS as readonly string[]).includes(c)) {
      throw new KernelError('bad_request', `无效的排除标签：${String(c)}（可选 ${FIELD_RECORD_CONFOUNDERS.join(' / ')}）`);
    }
    out.add(c as FieldRecordConfounder);
  }
  return [...out];
}

export const projectHashOf = (task: Task): string | null => (task.projectDir ? shortHash(normalizeProjectDir(task.projectDir), 10) : null);
export const taskLabelOf = (task: Task, role: RoleCategory): string => `${ROLE_CATEGORY_LABEL[role]}·${shortHash(task.id)}`;

function candidateFor(store: Store, seat: Seat, segment: ModelSegment): CandidateId {
  if (seat.candidateId && segment.reason !== 'switch') {
    const c = store.talent.candidate(seat.candidateId);
    if (c && c.model.backend === segment.backend && canonicalModelId(c.model.modelId) === canonicalModelId(segment.modelId)) return seat.candidateId;
  }
  const canon = canonicalModelId(segment.modelId);
  const existing = store.talent.candidates().find((c) => c.model.backend === segment.backend && canonicalModelId(c.model.modelId) === canon);
  if (existing) return existing.id;
  const id = candidateIdFromAnchor(`${segment.modelId}|${segment.backend}|${segment.modelId}`);
  if (!store.talent.candidate(id)) {
    store.talent.upsertCandidate({ id, name: segment.modelId, model: { backend: segment.backend, modelId: segment.modelId, effort: segment.effort }, strengths: '', weaknesses: '', available: true, rosterAnchor: null });
  }
  return id;
}

/** Pick the segment a record is about: explicit id, else the latest segment with substantive work, else the latest segment. */
export function pickSegment(
  store: Store, task: Task, seat: Seat, segmentId: string | null | undefined, now: number, activeSpan?: ActiveTurnSpanRef | null,
): ModelSegment {
  const segments = ensureSegments(store, seat);
  if (segments.length === 0) throw new KernelError('not_found', `成员 @${seat.handle} 尚无模型执行段`);
  if (segmentId) {
    const seg = segments.find((s) => s.id === segmentId);
    if (!seg) throw new KernelError('not_found', `成员 @${seat.handle} 没有模型执行段 ${segmentId}`);
    return seg;
  }
  for (let i = segments.length - 1; i >= 0; i--) {
    if (computeSegmentMetrics(store, task, seat, segments[i]!, segments, now, activeSpan).substantive) return segments[i]!;
  }
  return segments[segments.length - 1]!;
}

export function dedupeKeyOf(evaluator: FieldRecordEvaluator, task: Task, segment: ModelSegment, summary: string): string {
  return evaluator === 'lead' ? `lead:${task.id}:${segment.id}` : `user:${task.id}:${segment.id}:${shortHash(summary, 12)}`;
}

/** Build (but do not insert) an L1 record attributed to the model segment that actually did the work. */
export function buildFieldRecord(store: Store, input: BuildRecordInput): FieldRecordInsert {
  const { task, seat, now } = input;
  const summary = checkProfileText(input.summary, PROFILE_LIMITS.SUMMARY_MAX_LEN, '实测摘要', { projectDirs: [task.projectDir] });
  const segment = pickSegment(store, task, seat, input.segmentId, now, input.activeSpan);
  const segments = store.talent.segmentsOfSeat(task.id, seat.id);
  const m = computeSegmentMetrics(store, task, seat, segment, segments, now, input.activeSpan);
  if (input.requireSubstantive && !m.substantive) {
    throw new KernelError('bad_request', `成员 @${seat.handle} 的模型段（${segment.id}）尚无实质工作（进入审查的交付、审查结论或完成汇报），不可由主控写入模型实测`);
  }
  const role = parseRoleCategory(input.roleCategory) ?? roleCategoryOf(seat);
  const confounders = [...new Set([...parseConfounders(input.confounders), ...m.autoConfounders])];
  return {
    id: newId('fr') as FieldRecordId,
    candidateId: candidateFor(store, seat, segment),
    taskId: task.id, seatHandle: seat.handle, summary, metrics: m.metrics,
    confirmedByUser: input.status === 'confirmed', createdAt: now, status: input.status,
    profileKey: segment.profileKey, backend: segment.backend, modelId: segment.modelId, effort: segment.effort,
    roleCategory: role, seatId: seat.id, segmentId: segment.id, evaluator: input.evaluator,
    attributionQuality: m.mixedSwitch ? 'mixed_switch' : segment.reason === 'legacy' ? 'legacy' : 'clean',
    confounders, taskLabel: taskLabelOf(task, role), taskGroupKey: task.id, batchSeq: null,
    decidedAt: input.status === 'confirmed' ? now : null, revokedAt: null,
    projectHash: projectHashOf(task), dedupeKey: dedupeKeyOf(input.evaluator, task, segment, summary),
  };
}

export type { FieldRecord };
