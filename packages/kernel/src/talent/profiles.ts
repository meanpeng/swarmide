import {
  PROFILE_CLAIM_KIND_LABEL, PROFILE_LIMITS, ROLE_CATEGORY_LABEL,
  type Effort, type FieldRecord, type FieldRecordId, type ModelProfileSummary, type ProfileClaim, type ProfileConfidence,
  type ProfilePrior, type ProfileSliceMetrics, type RoleCategory, type TalentCandidate,
} from '@swarmide/shared';
import type { StoredClaim } from '../db/talent-repo';
import type { Store } from '../db/store';
import { canonicalModelId, parseProfileKey, profileKeyOf } from './keys';

export interface EvidenceStats {
  valid: FieldRecord[];
  distinctTasks: number;
  /** Counts only records bound to a known project (non-null projectHash); projectless tasks never inflate cross-project proof. */
  distinctProjects: number;
  lastAt: number | null;
}

/** Confirmed, same-profile evidence only; revoked / draft / foreign records never count. */
export function evidenceStats(store: Store, profileKey: string, ids: readonly FieldRecordId[]): EvidenceStats {
  const valid: FieldRecord[] = [];
  for (const id of new Set(ids)) {
    const r = store.fieldRecord(id);
    if (r && r.status === 'confirmed' && r.profileKey === profileKey) valid.push(r);
  }
  const hashes = store.fieldRecordProjectHashes(valid.map((r) => r.id));
  const distinctProjects = new Set(valid.map((r) => hashes.get(r.id)).filter((h): h is string => Boolean(h))).size;
  return {
    valid,
    distinctTasks: new Set(valid.map((r) => r.taskId ?? r.id)).size,
    distinctProjects,
    lastAt: valid.length ? Math.max(...valid.map((r) => r.decidedAt ?? r.createdAt)) : null,
  };
}

export function claimView(store: Store, c: StoredClaim, now: number): ProfileClaim {
  const ev = evidenceStats(store, c.profileKey, c.evidenceRecordIds);
  const lastEvidenceAt = ev.lastAt ?? c.lastEvidenceAt;
  const stale = c.status !== 'archived' && lastEvidenceAt !== null && now - lastEvidenceAt > PROFILE_LIMITS.STALE_AFTER_MS;
  const scopeNote = ev.distinctProjects >= 2 ? '跨项目验证' : ev.distinctProjects === 1 ? '单项目验证' : null;
  return {
    id: c.id, profileKey: c.profileKey, kind: c.kind, text: c.text, status: stale ? 'stale' : c.status,
    evidenceRecordIds: c.evidenceRecordIds, distinctTasks: ev.distinctTasks,
    scopeNote, lastEvidenceAt, createdAt: c.createdAt, updatedAt: c.updatedAt,
  };
}

const n = (v: number | null | undefined) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const segKeyOf = (r: FieldRecord) => (r.segmentId ? `seg:${r.segmentId}` : `rec:${r.id}`);

/**
 * L2 is never stored: it is recomputed from confirmed L1 so that an undo immediately cascades.
 * Multiple qualitative records on the same execution segment coexist, while objective metrics are counted once per segment.
 */
export function aggregateSlices(records: FieldRecord[]): ProfileSliceMetrics[] {
  // Collapse objective metrics per execution segment first so multi-evaluator comments never double-count work.
  const segGroups = new Map<string, { primary: FieldRecord; hasConfounder: boolean }>();
  for (const r of records) {
    const sk = segKeyOf(r);
    const hasConf = (r.confounders ?? []).length > 0;
    const prev = segGroups.get(sk);
    if (!prev) {
      segGroups.set(sk, { primary: r, hasConfounder: hasConf });
    } else {
      // Prefer lead record (or latest record) as primary metrics snapshot; merge confounders conservatively.
      const takeNew = (r.decidedAt ?? r.createdAt) >= (prev.primary.decidedAt ?? prev.primary.createdAt);
      segGroups.set(sk, { primary: takeNew ? r : prev.primary, hasConfounder: prev.hasConfounder || hasConf });
    }
  }

  const slices = new Map<string, { slice: ProfileSliceMetrics; tasks: Set<string>; minutes: number | null; countedSegs: Set<string> }>();
  const ensureSlice = (r: FieldRecord) => {
    const role = (r.roleCategory ?? 'impl') as RoleCategory;
    const effort = (r.effort ?? null) as Effort | null;
    const key = `${effort ?? ''}|${role}`;
    let s = slices.get(key);
    if (!s) {
      s = {
        slice: { effort, roleCategory: role, records: 0, distinctTasks: 0, mixedExcluded: 0, deliveries: 0, firstPassDeliveries: 0, reworkDeliveries: 0, qualityReworkRounds: 0, blockersRaised: 0, blockersUpheld: 0, blockersWaived: 0, verdictsGiven: 0, activeWorkMinutes: null },
        tasks: new Set(), minutes: null, countedSegs: new Set(),
      };
      slices.set(key, s);
    }
    return s;
  };

  for (const r of records) {
    const s = ensureSlice(r);
    s.slice.records++;
    s.tasks.add(r.taskId ?? r.id);
  }

  for (const [sk, { primary, hasConfounder }] of segGroups) {
    const s = ensureSlice(primary);
    if (s.countedSegs.has(sk)) continue;
    s.countedSegs.add(sk);
    const m = primary.metrics;
    if (primary.attributionQuality === 'mixed_switch') {
      s.slice.mixedExcluded += Math.max(1, n(m.mixedDeliveries));
      continue;
    }
    if (primary.attributionQuality === 'legacy') {
      s.slice.mixedExcluded += 1;
      continue;
    }
    // Mixed deliveries inside an otherwise clean segment are excluded per delivery opportunity (not the whole segment).
    s.slice.mixedExcluded += n(m.mixedDeliveries);
    s.slice.deliveries += n(m.deliveries);
    if (!hasConfounder) {
      s.slice.firstPassDeliveries += n(m.firstPassDeliveries);
      s.slice.reworkDeliveries += n(m.deliveries);
      s.slice.qualityReworkRounds += n(m.qualityReworkRounds);
    }
    s.slice.blockersRaised += n(m.blockersRaised);
    s.slice.blockersUpheld += n(m.blockersUpheld);
    s.slice.blockersWaived += n(m.blockersWaived);
    s.slice.verdictsGiven += n(m.verdictsGiven);
    if (typeof m.activeWorkMinutes === 'number') s.minutes = (s.minutes ?? 0) + m.activeWorkMinutes;
  }

  return [...slices.values()].map(({ slice, tasks, minutes }) => ({ ...slice, distinctTasks: tasks.size, activeWorkMinutes: minutes === null ? null : Math.round(minutes * 10) / 10 }))
    .sort((a, b) => b.records - a.records);
}

export function confidenceOf(cleanSegments: number, tasks: number, projects: number): ProfileConfidence {
  if (cleanSegments === 0) return 'none';
  if (cleanSegments >= 6 && tasks >= 3 && projects >= 2) return 'high';
  if (cleanSegments >= 3 && tasks >= 2) return 'medium';
  return 'low';
}

export function priorFor(candidates: TalentCandidate[], profileKey: string): ProfilePrior | null {
  const c = candidates.find((x) => profileKeyOf(x.model.backend, x.model.modelId) === profileKey && (x.strengths || x.weaknesses));
  return c ? { name: c.name, strengths: c.strengths, weaknesses: c.weaknesses } : null;
}

export function buildProfileSummary(store: Store, profileKey: string, now: number, candidates: TalentCandidate[] = store.candidates()): ModelProfileSummary {
  const parsed = parseProfileKey(profileKey);
  const records = store.fieldRecordsFiltered({ status: 'confirmed', profileKey });
  const hashes = store.fieldRecordProjectHashes(records.map((r) => r.id));
  const uniqueSegs = new Map<string, FieldRecord>();
  for (const r of records) uniqueSegs.set(segKeyOf(r), r);
  const cleanSegments = [...uniqueSegs.values()].filter((r) => r.attributionQuality !== 'mixed_switch' && r.attributionQuality !== 'legacy').length;
  const tasks = new Set(records.map((r) => r.taskId ?? r.id)).size;
  const projects = new Set(records.map((r) => hashes.get(r.id)).filter((h): h is string => Boolean(h))).size;
  const slices = aggregateSlices(records);
  const mixedExcluded = slices.reduce((acc, s) => acc + s.mixedExcluded, 0);
  const claims = store.claimsOf(profileKey).map((c) => claimView(store, c, now));
  const updatedAt = Math.max(0, ...records.map((r) => r.decidedAt ?? r.createdAt), ...claims.map((c) => c.updatedAt));
  return {
    profileKey,
    backend: parsed?.backend ?? 'antigravity',
    canonicalModelId: parsed?.canonicalModelId ?? canonicalModelId(profileKey),
    confidence: confidenceOf(cleanSegments, tasks, projects),
    totals: { records: records.length, distinctTasks: tasks, distinctProjects: projects, mixedExcluded },
    slices,
    claims,
    prior: priorFor(candidates, profileKey),
    latestRev: store.latestRevision(profileKey),
    updatedAt: updatedAt || null,
  };
}

export function knownProfileKeys(store: Store): string[] {
  return [...new Set([...store.recordProfileKeys(), ...store.claimProfileKeys()])].sort();
}

const CONFIDENCE_LABEL: Record<ProfileConfidence, string> = { none: '无', low: '低', medium: '中', high: '高' };
/** Hard character budget (~60–90 tokens) so check_resources stays compact; full claims live in talent_profile_get. */
export const COMPACT_PROFILE_MAX_CHARS = 110;
const clipChars = (s: string, max: number) => {
  const chars = [...s];
  return chars.length <= max ? s : `${chars.slice(0, Math.max(1, max - 1)).join('')}…`;
};

/** ~60–90 token résumé line for check_resources; stale / archived claims are left out. */
export function compactProfileLine(p: ModelProfileSummary): string {
  const active = p.claims.filter((c) => c.status === 'stable' || c.status === 'observation');
  const pick = (kind: ProfileClaim['kind'], max: number) => active.filter((c) => c.kind === kind)
    .sort((a, b) => (a.status === 'stable' ? 0 : 1) - (b.status === 'stable' ? 0 : 1)).slice(0, max)
    .map((c) => `${clipChars(c.text, 16)}${c.status === 'stable' ? '' : '?'}`);
  if (p.totals.records === 0 && active.length === 0) {
    if (!p.prior) return '无实测';
    const body = [p.prior.strengths && `擅长 ${clipChars(p.prior.strengths, 24)}`, p.prior.weaknesses && `短板 ${clipChars(p.prior.weaknesses, 24)}`].filter(Boolean).join('；');
    return clipChars(`无实测｜先验：${body}`, COMPACT_PROFILE_MAX_CHARS);
  }
  const sum = p.slices.reduce((acc, s) => ({
    deliveries: acc.deliveries + s.reworkDeliveries, firstPass: acc.firstPass + s.firstPassDeliveries, rework: acc.rework + s.qualityReworkRounds,
    raised: acc.raised + s.blockersRaised - s.blockersWaived, upheld: acc.upheld + s.blockersUpheld,
  }), { deliveries: 0, firstPass: 0, rework: 0, raised: 0, upheld: 0 });
  const roles = [...new Set(p.slices.map((s) => ROLE_CATEGORY_LABEL[s.roleCategory]))].slice(0, 3).join('/');
  const parts = [`实测${p.totals.records}条/${p.totals.distinctTasks}任务·置信${CONFIDENCE_LABEL[p.confidence]}${roles ? `·${roles}` : ''}`];
  const metrics: string[] = [];
  if (sum.deliveries) metrics.push(`一次过${sum.firstPass}/${sum.deliveries}`, `返工${sum.rework}轮`);
  if (sum.raised > 0) metrics.push(`阻断成立${sum.upheld}/${sum.raised}`);
  if (metrics.length) parts.push(metrics.join(' '));
  let out = parts.join('｜');
  for (const kind of ['strengths', 'weaknesses', 'cautions'] as const) {
    const items = pick(kind, kind === 'cautions' ? 1 : 2);
    if (!items.length) continue;
    const label = PROFILE_CLAIM_KIND_LABEL[kind];
    const remaining = COMPACT_PROFILE_MAX_CHARS - [...out].length - 1; // 1 for '｜'
    if (remaining < 8) break;
    const full = `${label}:${items.join('；')}`;
    if ([...full].length <= remaining) {
      out += `｜${full}`;
    } else {
      const firstOnly = `${label}:${items[0]!}`;
      if ([...firstOnly].length <= remaining) out += `｜${firstOnly}`;
      else out += `｜${clipChars(firstOnly, remaining)}`;
      break;
    }
  }
  return clipChars(out, COMPACT_PROFILE_MAX_CHARS);
}
