/** Review blocker identity (stable short ids) and the blocker selection behind `dispute` and `arbitrate`. */
import crypto from 'node:crypto';
import type { BoardRecord, ReviewBlocker } from '@swarmide/shared';

export function blockerIdentityKey(b: Pick<ReviewBlocker, 'file' | 'line' | 'repro' | 'why'>): string {
  return JSON.stringify([b.file, b.line, b.repro, b.why]);
}

export function blockerShortId(b: Pick<ReviewBlocker, 'file' | 'line' | 'repro' | 'why'>): string {
  return crypto.createHash('sha256').update(blockerIdentityKey(b)).digest('hex').slice(0, 8);
}

export interface SnapshottedBlocker extends ReviewBlocker {
  index: number;
  id: string;
}

export function selectDisputedBlockers(params: {
  currentBlockers: readonly ReviewBlocker[];
  originalBlockers: readonly ReviewBlocker[];
  /** From the dispute runtime schema: non-empty, trimmed, non-empty ids. */
  ids: readonly string[] | undefined;
  /** From the dispute runtime schema: non-negative integers. */
  indices: readonly number[] | undefined;
  hasPriorArbitration: boolean;
}): { indices: number[]; blockers: SnapshottedBlocker[] } | { code: 'bad_request' | 'conflict'; error: string } {
  const { currentBlockers, originalBlockers, ids: rawIds, indices: rawIndices, hasPriorArbitration } = params;
  const wrap = (b: ReviewBlocker, index: number): SnapshottedBlocker => ({ ...b, index, id: blockerShortId(b) });
  const currentById = new Map<string, { blocker: ReviewBlocker; index: number }>();
  currentBlockers.forEach((b, i) => currentById.set(blockerShortId(b), { blocker: b, index: i }));

  if (rawIds !== undefined) {
    const blockers: SnapshottedBlocker[] = [];
    const seen = new Set<string>();
    for (const id of rawIds) {
      const hit = currentById.get(id);
      if (!hit) return { code: 'conflict', error: `阻断项 ${id} 不在当前阻断列表中（可能已被先前仲裁降级），请核对最新阻断列表` };
      if (!seen.has(id)) {
        seen.add(id);
        blockers.push(wrap(hit.blocker, hit.index));
      }
    }
    return { indices: blockers.map((b) => b.index), blockers };
  }

  if (rawIndices === undefined) {
    return { indices: [], blockers: currentBlockers.map((b, index) => wrap(b, index)) };
  }
  const source = hasPriorArbitration ? originalBlockers : currentBlockers;
  if (hasPriorArbitration && !source.length) {
    return { code: 'conflict', error: '本轮阻断列表已在先前仲裁中变动，请改传 blockerIds 指定目标阻断' };
  }
  const indices: number[] = [];
  const blockers: SnapshottedBlocker[] = [];
  const seen = new Set<number>();
  for (const idx of rawIndices) {
    if (source.length > 0 && idx >= source.length)
      return { code: 'bad_request', error: `无效的阻断项索引 ${idx}（有效范围 0..${source.length - 1}）` };
    if (seen.has(idx)) continue;
    seen.add(idx);
    indices.push(idx);
    if (source.length > 0) {
      const candidate = source[idx]!;
      const id = blockerShortId(candidate);
      if (!currentById.has(id)) return { code: 'conflict', error: `原反馈中的阻断项 #${idx}（id=${id}）已在先前仲裁中降级，无需重复申诉` };
      blockers.push(wrap(candidate, idx));
    }
  }
  return { indices, blockers };
}

export function resolveArbitrationTargets(params: {
  currentBlockers: readonly ReviewBlocker[];
  demoteAll: boolean;
  rawIds: readonly string[];
  disputeEvent: BoardRecord | null;
  assignmentId: string;
  round: number;
  hasPriorArbitration: boolean;
}): { targets: ReviewBlocker[] } | { code: 'bad_request' | 'conflict'; error: string } {
  const { currentBlockers, demoteAll, rawIds, disputeEvent, assignmentId, round, hasPriorArbitration } = params;
  if (demoteAll) return { targets: [...currentBlockers] };

  const byId = new Map<string, ReviewBlocker>();
  for (const b of currentBlockers) byId.set(blockerShortId(b), b);

  const pickByIds = (ids: string[]) => {
    const out: ReviewBlocker[] = [];
    const seen = new Set<string>();
    for (const id of ids) {
      const hit = byId.get(id);
      if (!hit)
        return { code: 'conflict' as const, error: `阻断项 ${id} 不在当前阻断列表中（可能已被先前仲裁降级或已变更），请核对最新阻断列表` };
      if (!seen.has(id)) {
        seen.add(id);
        out.push(hit);
      }
    }
    return { targets: out };
  };

  if (rawIds.length > 0) {
    const ids: string[] = [];
    for (const raw of rawIds) {
      if (!raw.trim()) return { code: 'bad_request', error: `无效的阻断项 ID：${raw}` };
      ids.push(raw.trim());
    }
    return pickByIds(ids);
  }

  if (disputeEvent) {
    const p = disputeEvent.payload as {
      type?: string;
      assignmentId?: string;
      round?: number;
      disputedBlockers?: SnapshottedBlocker[];
    } | null;
    if (
      disputeEvent.kind !== 'gate' ||
      p?.type !== 'dispute' ||
      p.assignmentId !== assignmentId ||
      (typeof p.round === 'number' && p.round !== round)
    ) {
      return { code: 'bad_request', error: `申诉记录 #${disputeEvent.seq} 与当前交付或轮次不匹配` };
    }
    const snap = Array.isArray(p.disputedBlockers) ? p.disputedBlockers : [];
    if (!snap.length) return { code: 'conflict', error: `申诉记录 #${disputeEvent.seq} 未绑定具体阻断快照，请使用 demoteIds 或 demoteAll` };
    return pickByIds(snap.map((b) => b.id || blockerShortId(b)));
  }

  if (hasPriorArbitration) {
    return {
      code: 'conflict',
      error: '本轮阻断列表已在先前仲裁中变动，原始下标已偏移；请改用 demoteIds、disputeSeq 或 demoteAll 精确指定目标阻断',
    };
  }
  return { targets: [] };
}
