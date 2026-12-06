import type {
  AttributionQuality, BackendKind, FieldRecord, FieldRecordConfounder, FieldRecordStatus, ProfileClaimStatus,
  ProfileConfidence, ProfileSliceMetrics, ProfileUpdateDiffLine,
} from '@swarmide/shared';
import { errorMessage } from '../shared';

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

export const charCount = (s: string): number => [...s].length;

export function confidenceBadge(confidence: ProfileConfidence): { label: string; variant: 'muted' | 'info' | 'success' } {
  return confidence === 'none' ? { label: '外部先验', variant: 'muted' }
    : confidence === 'low' ? { label: '观察积累中', variant: 'info' }
      : { label: '已验证', variant: 'success' };
}

export const recordStatusOf = (r: Pick<FieldRecord, 'status' | 'confirmedByUser'>): FieldRecordStatus =>
  r.status ?? (r.confirmedByUser ? 'confirmed' : 'draft');

export const isRpcConflict = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'conflict';

export const errorText = (err: unknown): string => errorMessage(err, '操作失败，请重试');

export function formatDiffStatus(line: Pick<ProfileUpdateDiffLine, 'statusBefore' | 'statusAfter'>): { label: string; toStable: boolean } | null {
  const before = line.statusBefore ? CLAIM_STATUS_LABEL[line.statusBefore] : null;
  const after = line.statusAfter ? CLAIM_STATUS_LABEL[line.statusAfter] : null;
  const toStable = line.statusAfter === 'stable' && line.statusBefore !== 'stable';
  if (before && after && line.statusBefore !== line.statusAfter) return { label: `${before} → ${after}`, toStable };
  if (!before && after) return { label: line.statusAfter === 'stable' ? `直接写入${after}` : `进入${after}`, toStable };
  return after ? { label: after, toStable: false } : before ? { label: before, toStable: false } : null;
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

export function summarizeSlices(slices: readonly ProfileSliceMetrics[]): ProfileHeadline {
  let minutes: number | null = null;
  let fpNum = 0;
  let fpDen = 0;
  let qualityReworkRounds = 0;
  let upNum = 0;
  let upDen = 0;
  let blockersWaived = 0;
  let verdictsGiven = 0;
  let mixedExcluded = 0;
  for (const s of slices) {
    if (typeof s.activeWorkMinutes === 'number') minutes = (minutes ?? 0) + s.activeWorkMinutes;
    fpNum += s.firstPassDeliveries;
    fpDen += s.reworkDeliveries;
    qualityReworkRounds += s.qualityReworkRounds;
    upNum += s.blockersUpheld;
    upDen += Math.max(0, s.blockersRaised - s.blockersWaived);
    blockersWaived += s.blockersWaived;
    verdictsGiven += s.verdictsGiven;
    mixedExcluded += s.mixedExcluded;
  }
  return {
    firstPass: { num: fpNum, den: fpDen }, qualityReworkRounds,
    blockersUpheld: { num: upNum, den: upDen }, blockersWaived, verdictsGiven, activeWorkMinutes: minutes, mixedExcluded,
  };
}

export const formatRatio = (m: RatioMetric): string =>
  m.den <= 0 ? '样本不足' : `${m.num}/${m.den}（${Math.round((m.num / m.den) * 100)}%）`;

export const formatMinutes = (minutes: number | null): string =>
  minutes === null ? '样本不足' : minutes < 60 ? `${Math.round(minutes * 10) / 10} 分钟` : `${Math.round((minutes / 60) * 10) / 10} 小时`;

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

export const isReadonlyRosterRecord = (r: Pick<FieldRecord, 'id'>): boolean => r.id.startsWith('fr_roster_');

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
export function candidateProfileKey(backend: BackendKind, modelId: string): string {
  let id = modelId.trim().toLowerCase();
  while (EFFORT_SUFFIX.test(id)) id = id.replace(EFFORT_SUFFIX, '');
  return `${backend}::${id || modelId.trim().toLowerCase()}`;
}
