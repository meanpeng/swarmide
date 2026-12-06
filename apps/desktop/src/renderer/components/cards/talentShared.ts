import type {
  AttributionQuality, BackendKind, FieldRecord, FieldRecordConfounder, FieldRecordStatus, ProfileClaimStatus,
  ProfileConfidence, ProfileSliceMetrics, ProfileUpdateDiffLine,
} from '@swarmide/shared';

/** 模型简历视图共用的中文标签与指标口径（与内核 compactProfileLine 的分母口径保持一致）。 */

export const CLAIM_STATUS_LABEL: Record<ProfileClaimStatus, string> = {
  observation: '观察期', stable: '稳定画像', archived: '已归档', stale: '已过时',
};

export const DIFF_OP_LABEL: Record<ProfileUpdateDiffLine['op'], string> = {
  add: '新增', update: '更新', promote: '晋升', archive: '归档',
};

export const RECORD_STATUS_LABEL: Record<FieldRecordStatus, string> = {
  draft: '待确认', confirmed: '已确认', ignored: '已忽略', revoked: '已撤销',
};

export const CONFOUNDER_LABEL: Record<FieldRecordConfounder, string> = {
  spec_change: '需求变更', env_infra: '环境问题', quota_limit: '额度受限', merge_conflict: '合入冲突',
};

export const ATTRIBUTION_LABEL: Record<AttributionQuality, string> = {
  clean: '归属清晰', mixed_switch: '中途换模型', legacy: '历史记录',
};

/** 置信度徽标：无实测时为「外部先验」，少量样本为「观察积累中」，达到中/高置信为「已验证」。 */
export function confidenceBadge(confidence: ProfileConfidence): { label: string; variant: 'muted' | 'info' | 'success' } {
  if (confidence === 'none') return { label: '外部先验', variant: 'muted' };
  if (confidence === 'low') return { label: '观察积累中', variant: 'info' };
  return { label: '已验证', variant: 'success' };
}

export const recordStatusOf = (r: Pick<FieldRecord, 'status' | 'confirmedByUser'>): FieldRecordStatus =>
  r.status ?? (r.confirmedByUser ? 'confirmed' : 'draft');

export const isRpcConflict = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'conflict';

export const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err)) || '操作失败，请重试';

export function formatDiffStatus(line: Pick<ProfileUpdateDiffLine, 'statusBefore' | 'statusAfter'>): { label: string; toStable: boolean } | null {
  const before = line.statusBefore ? CLAIM_STATUS_LABEL[line.statusBefore] : null;
  const after = line.statusAfter ? CLAIM_STATUS_LABEL[line.statusAfter] : null;
  const toStable = line.statusAfter === 'stable' && line.statusBefore !== 'stable';
  if (before && after && line.statusBefore !== line.statusAfter) return { label: `${before} → ${after}`, toStable };
  if (!before && after) return { label: line.statusAfter === 'stable' ? `直接写入${after}` : `进入${after}`, toStable };
  if (after) return { label: after, toStable: false };
  if (before) return { label: before, toStable: false };
  return null;
}

export interface RatioMetric { num: number; den: number }

export interface ProfileHeadline {
  firstPass: RatioMetric;
  qualityReworkRounds: number;
  blockersUpheld: RatioMetric;
  blockersWaived: number;
  verdictsGiven: number;
  activeWorkMinutes: number | null;
  mixedExcluded: number;
}

/** 汇总各切片：首次通过率分母为剔除混杂因素后的交付数，阻断成立率分母为提出数减去豁免数。 */
export function summarizeSlices(slices: readonly ProfileSliceMetrics[]): ProfileHeadline {
  let minutes: number | null = null;
  const acc = slices.reduce((a, s) => {
    if (typeof s.activeWorkMinutes === 'number') minutes = (minutes ?? 0) + s.activeWorkMinutes;
    return {
      fpNum: a.fpNum + s.firstPassDeliveries, fpDen: a.fpDen + s.reworkDeliveries,
      rework: a.rework + s.qualityReworkRounds,
      upNum: a.upNum + s.blockersUpheld, upDen: a.upDen + Math.max(0, s.blockersRaised - s.blockersWaived),
      waived: a.waived + s.blockersWaived, verdicts: a.verdicts + s.verdictsGiven, mixed: a.mixed + s.mixedExcluded,
    };
  }, { fpNum: 0, fpDen: 0, rework: 0, upNum: 0, upDen: 0, waived: 0, verdicts: 0, mixed: 0 });
  return {
    firstPass: { num: acc.fpNum, den: acc.fpDen },
    qualityReworkRounds: acc.rework,
    blockersUpheld: { num: acc.upNum, den: acc.upDen },
    blockersWaived: acc.waived,
    verdictsGiven: acc.verdicts,
    activeWorkMinutes: minutes,
    mixedExcluded: acc.mixed,
  };
}

/** 有样本时写「x/y（百分比）」，分母为 0 时写「样本不足」而不是 0%。 */
export function formatRatio(m: RatioMetric): string {
  if (m.den <= 0) return '样本不足';
  return `${m.num}/${m.den}（${Math.round((m.num / m.den) * 100)}%）`;
}

export function formatMinutes(minutes: number | null): string {
  if (minutes === null) return '样本不足';
  if (minutes < 60) return `${Math.round(minutes * 10) / 10} 分钟`;
  return `${Math.round((minutes / 60) * 10) / 10} 小时`;
}

/**
 * 有效活跃工时中位数，口径对齐内核 L2（aggregateSlices）：
 * 1) 按内核遍历顺序（created_at, rowid 升序）为每个执行段选主记录，时间相同按插入较晚者优先；
 * 2) 再按主记录的归属质量整段剔除 mixed_switch / legacy；样本数按执行段计。
 * `newestFirst` 须是 talent/profile 返回的 recentRecords 顺序（即内核顺序的倒序）。
 */
export function medianActiveMinutes(newestFirst: readonly FieldRecord[]): { median: number | null; samples: number } {
  const primaryBySegment = new Map<string, FieldRecord>();
  for (const r of [...newestFirst].reverse()) {
    if (recordStatusOf(r) !== 'confirmed') continue;
    const key = r.segmentId ? `seg:${r.segmentId}` : `rec:${r.id}`;
    const prev = primaryBySegment.get(key);
    if (!prev || (r.decidedAt ?? r.createdAt) >= (prev.decidedAt ?? prev.createdAt)) primaryBySegment.set(key, r);
  }
  const values = [...primaryBySegment.values()]
    .filter((r) => r.attributionQuality !== 'mixed_switch' && r.attributionQuality !== 'legacy')
    .map((r) => r.metrics.activeWorkMinutes)
    .filter((v): v is number => typeof v === 'number')
    .sort((a, b) => a - b);
  if (!values.length) return { median: null, samples: 0 };
  const mid = Math.floor(values.length / 2);
  const median = values.length % 2 ? values[mid]! : (values[mid - 1]! + values[mid]!) / 2;
  return { median: Math.round(median * 10) / 10, samples: values.length };
}

/** roster.md 受控区块之外的手写旧记录：内核按 fr_roster_ 前缀生成只读兼容行，不在 SQLite 中，不能撤销。 */
export const isReadonlyRosterRecord = (r: Pick<FieldRecord, 'id'>): boolean => r.id.startsWith('fr_roster_');

/** 单条实测记录的客观指标摘要。 */
export function recordMetricPills(r: FieldRecord): string[] {
  const m = r.metrics;
  const out: string[] = [];
  if (typeof m.deliveries === 'number' && m.deliveries > 0) {
    out.push(typeof m.firstPassDeliveries === 'number' ? `一次通过 ${m.firstPassDeliveries}/${m.deliveries}` : `交付 ${m.deliveries} 次`);
  }
  if (typeof m.qualityReworkRounds === 'number' && m.qualityReworkRounds > 0) out.push(`质量返工 ${m.qualityReworkRounds} 轮`);
  else if (typeof m.reviewRounds === 'number') out.push(`审查 ${m.reviewRounds} 轮`);
  if (typeof m.blockersRaised === 'number' && m.blockersRaised > 0) {
    const waived = typeof m.blockersWaived === 'number' ? m.blockersWaived : 0;
    out.push(`阻断成立 ${m.blockersUpheld ?? 0}/${Math.max(0, m.blockersRaised - waived)}${waived ? `（豁免 ${waived}）` : ''}`);
  }
  if (typeof m.verdictsGiven === 'number' && m.verdictsGiven > 0) out.push(`审查结论 ${m.verdictsGiven} 次`);
  if (typeof m.activeWorkMinutes === 'number') out.push(`活跃 ${formatMinutes(m.activeWorkMinutes)}`);
  else if (typeof m.wallMinutes === 'number') out.push(`耗时 ${m.wallMinutes} 分钟`);
  return out;
}

const EFFORT_SUFFIX = /-(none|low|medium|high|xhigh|max|ultra)$/i;
/** 与内核 talent/keys.ts 的 profileKeyOf 同口径（去掉末尾推理强度后缀），仅用于界面把候选模型与简历对上。 */
export function candidateProfileKey(backend: BackendKind, modelId: string): string {
  let id = modelId.trim().toLowerCase();
  while (EFFORT_SUFFIX.test(id)) id = id.replace(EFFORT_SUFFIX, '');
  return `${backend}::${id || modelId.trim().toLowerCase()}`;
}
