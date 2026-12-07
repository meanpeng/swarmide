import {
  PROFILE_CLAIM_KIND_LABEL, PROFILE_LIMITS, ROLE_CATEGORY_LABEL,
  type Effort, type FieldRecord, type FieldRecordId, type ModelProfileSummary, type ProfileClaim, type ProfileConfidence,
  type ProfileExecutionSlice, type ProfilePrior, type ProfileSliceMetrics, type RoleCategory, type TalentCandidate,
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

export const taskGroupKeyOf = (r: Pick<FieldRecord, 'taskId' | 'taskGroupKey'>): string | null =>
  r.taskId ?? r.taskGroupKey ?? null;

/** Count distinct tasks across records; unattributed records (neither taskId nor taskGroupKey) never inflate task count. */
export const countDistinctTasks = (records: readonly Pick<FieldRecord, 'taskId' | 'taskGroupKey'>[]): number =>
  new Set(records.map(taskGroupKeyOf).filter((k): k is string => Boolean(k))).size;

/** Confirmed, same-profile evidence only; revoked / draft / foreign records never count. */
export function evidenceStats(store: Store, profileKey: string, ids: readonly FieldRecordId[]): EvidenceStats {
  const valid: FieldRecord[] = [];
  for (const id of new Set(ids)) {
    const r = store.talent.fieldRecord(id);
    if (r && r.status === 'confirmed' && r.profileKey === profileKey) valid.push(r);
  }
  const hashes = store.talent.fieldRecordProjectHashes(valid.map((r) => r.id));
  const distinctProjects = new Set(valid.map((r) => hashes.get(r.id)).filter((h): h is string => Boolean(h))).size;
  return {
    valid,
    distinctTasks: countDistinctTasks(valid),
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
    const tk = taskGroupKeyOf(r);
    if (tk) s.tasks.add(tk);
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

export function buildProfileSummary(store: Store, profileKey: string, now: number, candidates: TalentCandidate[] = store.talent.candidates()): ModelProfileSummary {
  const parsed = parseProfileKey(profileKey);
  const records = store.talent.fieldRecordsFiltered({ status: 'confirmed', profileKey });
  const hashes = store.talent.fieldRecordProjectHashes(records.map((r) => r.id));
  const uniqueSegs = new Map<string, FieldRecord>();
  for (const r of records) uniqueSegs.set(segKeyOf(r), r);
  const cleanSegments = [...uniqueSegs.values()].filter((r) => r.attributionQuality !== 'mixed_switch' && r.attributionQuality !== 'legacy').length;
  const tasks = countDistinctTasks(records);
  const projects = new Set(records.map((r) => hashes.get(r.id)).filter((h): h is string => Boolean(h))).size;
  const slices = aggregateSlices(records);
  const mixedExcluded = slices.reduce((acc, s) => acc + s.mixedExcluded, 0);
  const claims = store.talent.claimsOf(profileKey).map((c) => claimView(store, c, now));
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
    latestRev: store.talent.latestRevision(profileKey),
    updatedAt: updatedAt || null,
  };
}

export function knownProfileKeys(store: Store): string[] {
  return [...new Set([...store.talent.recordProfileKeys(), ...store.talent.claimProfileKeys()])].sort();
}

const CONFIDENCE_LABEL: Record<ProfileConfidence, string> = { none: '无', low: '低', medium: '中', high: '高' };
/** Hard character budget (~60–90 tokens) so check_resources stays compact; full claims live in talent_profile_get. */
export const COMPACT_PROFILE_MAX_CHARS = 110;
const clipChars = (s: string, max: number) => {
  const chars = [...s];
  return chars.length <= max ? s : `${chars.slice(0, Math.max(1, max - 1)).join('')}…`;
};


const EFFORT_ORDER: readonly string[] = ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
/**
 * One segment per effort tier (null = 档未知): sample count plus role-applicable ratios — 一次过 over reworkDeliveries,
 * 阻断成立 over raised minus waived. Mixed/legacy and confounded deliveries are already excluded by aggregateSlices.
 * Tiers that do not fit degrade to the bare `档×样本` form, then are counted into `omitted` (also when only the ratios were lost) so the hint points to talent_profile_get.
 */
function tierSegments(slices: readonly ProfileSliceMetrics[], budget: number, withHint = false): { shown: string[]; omitted: number } {
  const byTier = new Map<string, ProfileSliceMetrics[]>();
  for (const s of slices) byTier.set(s.effort ?? '', [...(byTier.get(s.effort ?? '') ?? []), s]);
  const tiers = [...byTier.entries()].map(([tier, list]) => ({ tier, records: list.reduce((a, s) => a + s.records, 0), list }))
    .sort((a, b) => b.records - a.records || EFFORT_ORDER.indexOf(a.tier) - EFFORT_ORDER.indexOf(b.tier));
  const reserve = 24; // room for the `｜略N档→talent_profile_get` hint
  const shown: string[] = [];
  let used = 0;
  let omitted = 0;
  for (const [i, t] of tiers.entries()) {
    const name = t.tier || '档未知';
    const parts = t.list.flatMap((s) => {
      const role = ROLE_CATEGORY_LABEL[s.roleCategory];
      const raised = s.blockersRaised - s.blockersWaived;
      return [
        ...(s.reworkDeliveries > 0 ? [`${role}过${s.firstPassDeliveries}/${s.reworkDeliveries}`] : []),
        ...(raised > 0 ? [`${role}阻${s.blockersUpheld}/${raised}`] : []),
      ];
    });
    const bare = `${name}×${t.records}`;
    const roles = [...new Set(t.list.map((s) => ROLE_CATEGORY_LABEL[s.roleCategory]))].join('/');
    const full = `${bare} ${parts.length ? parts.join(' ') : roles}`;
    const left = budget - used - (withHint || i < tiers.length - 1 ? reserve : 0);
    const pick = [full, bare].find((c) => [...c].length + 1 <= left);
    if (pick) { shown.push(pick); used += [...pick].length + 1; }
    else omitted++;
    // A tier that lost its ratios (bare form or dropped) must be flagged, never confused with a tier that has none.
    if (pick && parts.length && pick !== full) omitted++;
  }
  return withHint || !omitted ? { shown, omitted } : tierSegments(slices, budget, true);
}

function executionLine(slice: ProfileExecutionSlice): string {
  const { effort, roleCategory, segments, firstReview, firstReviewByPanel, qualityReworkRounds, activeWorkMinutes, output } = slice;
  const meanOutput = output?.reportedTurns ? Math.round(output.tokens / output.reportedTurns) : null;
  const panel = firstReviewByPanel.length === 1 ? firstReviewByPanel[0] : undefined;
  const reviewer = panel?.missingVerdicts === 0 && panel.reviewers.length === 1 ? panel.reviewers[0] : null;
  const review = reviewer && panel
    ? `${clipChars(reviewer.modelId, 20)}${reviewer.effort ? `/${reviewer.effort}` : ''}审 ${panel.passed}/${panel.total}`
    : firstReview.total ? `首审${firstReview.total}样本/${firstReviewByPanel.length}组` : null;
  return [
    `${effort ?? '默认档'}${ROLE_CATEGORY_LABEL[roleCategory]}×${segments}段`,
    review,
    qualityReworkRounds ? `返修${qualityReworkRounds}` : null,
    activeWorkMinutes === null ? null : `段均活跃${Math.round(activeWorkMinutes * 10 / segments) / 10}分`,
    meanOutput === null || !output ? null : `回合均出${meanOutput}(${output.reportedTurns}/${Math.max(output.finishedTurns, output.reportedTurns)})`,
  ].filter(Boolean).join(' ');
}

/** ~60–90 token résumé line for check_resources; stale / archived claims are left out. */
export function compactProfileLine(p: ModelProfileSummary, execution: readonly ProfileExecutionSlice[] = []): string {
  const active = p.claims.filter((c) => c.status === 'stable' || c.status === 'observation');
  const pick = (kind: ProfileClaim['kind'], max: number) => active.filter((c) => c.kind === kind)
    .sort((a, b) => (a.status === 'stable' ? 0 : 1) - (b.status === 'stable' ? 0 : 1)).slice(0, max)
    .map((c) => `${clipChars(c.text, 16)}${c.status === 'stable' ? '' : '?'}`);
  if (!execution.length && p.totals.records === 0 && active.length === 0) {
    if (!p.prior) return '无实测';
    const body = [p.prior.strengths && `擅长 ${clipChars(p.prior.strengths, 24)}`, p.prior.weaknesses && `短板 ${clipChars(p.prior.weaknesses, 24)}`].filter(Boolean).join('；');
    return clipChars(`无实测｜先验：${body}`, COMPACT_PROFILE_MAX_CHARS);
  }
  let out: string;
  if (execution.length) {
    const measured = [...execution].sort((a, b) => b.segments - a.segments || EFFORT_ORDER.indexOf(a.effort ?? '') - EFFORT_ORDER.indexOf(b.effort ?? ''));
    const lead = measured.shift()!;
    out = [p.totals.records > 0 ? `实测${p.totals.records}条/${p.totals.distinctTasks}任务` : '执行观测', executionLine(lead)].join('｜');
    if (measured.length) out += `｜其余${measured.length}组见详情`;
  } else {
    const header = `实测${p.totals.records}条/${p.totals.distinctTasks}任务·置信${CONFIDENCE_LABEL[p.confidence]}`;
    const { shown, omitted } = tierSegments(p.slices, COMPACT_PROFILE_MAX_CHARS - [...header].length);
    out = [header, ...shown].join('｜');
    if (omitted) out += `｜略${omitted}档→talent_profile_get`;
  }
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
