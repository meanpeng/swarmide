import {
  PROFILE_CLAIM_KINDS, PROFILE_CLAIM_LIMITS, PROFILE_LIMITS, type BackendKind, type BoardRecord, type BoardSeq,
  type FieldRecord, type FieldRecordId, type ModelProfileDetail, type ProfileProposalDecisionResult, type ProfileRollbackResult,
  type ProfileUpdateDiffLine, type ProfileUpdateOp, type ProfileUpdateProposalPayload, type Seat, type Task,
  type TalentProfileListResult, type TaskId,
} from '@swarmide/shared';
import type { StoredClaim } from '../db/talent-repo';
import type { Store } from '../db/store';
import { KernelError } from '../errors';
import { newId } from '../util/ids';
import { ALL_BACKENDS, fromSnapshotOf, isLeadFullAccess, requireTask } from '../util/lookups';
import { executionByProfile } from './execution';
import { checkProfileText } from './guard';
import { parseProfileKey, profileKeyOf } from './keys';
import { assertLeadSeat, publishTalentUpdate, type TalentServiceDeps } from './ports';
import {
  buildProfileSummary, claimView, compactProfileLine, countDistinctTasks, evidenceStats, knownProfileKeys,
} from './profiles';

export class ProfileClaims {
  constructor(private readonly deps: TalentServiceDeps) {}

  private get store(): Store { return this.deps.store; }

  private parseKeyOrThrow(raw: unknown, msg = 'profileKey 格式应为 backend::modelId'): string {
    const parsed = parseProfileKey(String(raw ?? ''));
    if (!parsed) throw new KernelError('bad_request', msg);
    return profileKeyOf(parsed.backend, parsed.canonicalModelId);
  }

  private reconcileClaim(profileKey: string, c: StoredClaim, now: number, filterMode: 'non_revoked' | 'confirmed'): { claim: StoredClaim; changed: boolean } {
    if (c.status === 'archived') return { claim: filterMode === 'confirmed' ? { ...c, updatedAt: now } : c, changed: false };
    const ev = evidenceStats(this.store, profileKey, c.evidenceRecordIds);
    const live = filterMode === 'confirmed'
      ? ev.valid.map((r) => r.id)
      : c.evidenceRecordIds.filter((id) => this.store.talent.fieldRecord(id)?.status !== 'revoked');
    if (filterMode === 'non_revoked' && live.length === c.evidenceRecordIds.length) return { claim: c, changed: false };
    const status = live.length === 0 ? 'archived' : c.status === 'stable' && ev.distinctTasks < PROFILE_LIMITS.STABLE_MIN_DISTINCT_TASKS ? 'observation' : c.status;
    return {
      claim: { ...c, evidenceRecordIds: live, status, lastEvidenceAt: live.length === 0 ? null : ev.lastAt, updatedAt: now },
      changed: true,
    };
  }

  /** Drop revoked evidence from claims: empty claims are archived, stable claims below the task threshold fall back to observation. */
  cascadeEvidence(profileKey: string, now: number): void {
    let changed = false;
    const after = this.store.talent.claimsOf(profileKey).map((c) => {
      const r = this.reconcileClaim(profileKey, c, now, 'non_revoked');
      if (r.changed) changed = true;
      return r.claim;
    });
    if (!changed) return;
    this.store.talent.replaceClaims(profileKey, after);
    this.store.talent.insertRevision({ profileKey, actor: 'kernel', note: '撤销实测记录后级联更新证据', taskId: null, proposalSeq: null, snapshot: after, createdAt: now });
  }

  private profileKeyFromArgs(args: Record<string, unknown>): string {
    if (typeof args.profileKey === 'string' && args.profileKey.trim()) {
      return this.parseKeyOrThrow(args.profileKey, 'profileKey 格式应为 backend::modelId（backend 须为 claude-code / codex / antigravity）');
    }
    const backend = String(args.backend ?? '') as BackendKind;
    const modelId = String(args.modelId ?? '').trim();
    if (!ALL_BACKENDS.includes(backend) || !modelId) throw new KernelError('bad_request', '请提供 profileKey（backend::modelId）或 backend + modelId');
    return profileKeyOf(backend, modelId);
  }

  private validateEvidence(task: Task, profileKey: string, ids: unknown, strict: boolean, required: boolean): FieldRecordId[] {
    const list = Array.isArray(ids) ? [...new Set(ids.map(String))] as FieldRecordId[] : [];
    if (required && list.length === 0) throw new KernelError('bad_request', 'L3 条款必须绑定 evidenceRecordIds（同一模型的已确认实测记录）');
    for (const id of list) {
      const r = this.store.talent.fieldRecord(id);
      if (!r) throw new KernelError('not_found', `证据记录 ${id} 不存在`);
      if (r.profileKey !== profileKey) throw new KernelError('bad_request', `证据记录 ${id} 属于 ${r.profileKey ?? '未知模型'}，不能作为 ${profileKey} 的证据`);
      if (r.seatId && r.taskId === task.id && r.seatId === task.leadSeatId) throw new KernelError('bad_request', '主控自身座位的记录不能作为证据');
      if (strict ? r.status !== 'confirmed' : r.status !== 'confirmed' && r.status !== 'draft') {
        throw new KernelError('conflict', `证据记录 ${id} 当前状态为 ${r.status}，${strict ? '须先由用户确认' : '已不可用'}`);
      }
    }
    return list;
  }

  /** Applies ops to a copy of the profile's claims, enforcing caps, text guard and the distinct-task promotion gate. */
  private applyOps(task: Task, profileKey: string, ops: ProfileUpdateOp[], strict: boolean, now: number): { claims: StoredClaim[]; diff: ProfileUpdateDiffLine[]; evidence: FieldRecordId[] } {
    const claims = new Map(this.store.talent.claimsOf(profileKey).map((c) => [c.id, { ...c }]));
    const diff: ProfileUpdateDiffLine[] = [];
    const evidence = new Set<FieldRecordId>();
    const distinct = (ids: FieldRecordId[]) => {
      const recs = ids.map((id) => this.store.talent.fieldRecord(id)).filter((r): r is FieldRecord => Boolean(r) && (strict ? r!.status === 'confirmed' : r!.status === 'confirmed' || r!.status === 'draft'));
      return { tasks: countDistinctTasks(recs), last: recs.length ? Math.max(...recs.map((r) => r.decidedAt ?? r.createdAt)) : null };
    };
    const requireStable = (ids: FieldRecordId[]) => {
      const d = distinct(ids);
      if (d.tasks < PROFILE_LIMITS.STABLE_MIN_DISTINCT_TASKS) {
        throw new KernelError('conflict', `晋升为稳定结论需要至少 ${PROFILE_LIMITS.STABLE_MIN_DISTINCT_TASKS} 个不同任务的证据（当前 ${d.tasks} 个）`);
      }
    };
    const getClaim = (id: unknown) => {
      const c = typeof id === 'string' ? claims.get(id) : undefined;
      if (!c) throw new KernelError('not_found', `条款 ${String(id)} 不存在或不属于 ${profileKey}`);
      return c;
    };
    const mergeEvidence = (c: StoredClaim, rawIds: unknown) => {
      if (rawIds === undefined) return;
      const ids = this.validateEvidence(task, profileKey, rawIds, strict, false);
      c.evidenceRecordIds = [...new Set([...c.evidenceRecordIds, ...ids])];
      ids.forEach((i) => evidence.add(i));
    };
    const view = (c: StoredClaim | null) => (c ? claimView(this.store, c, now).status : null);
    for (const op of ops) {
      switch (op.op) {
        case 'add': {
          if (!PROFILE_CLAIM_KINDS.includes(op.kind)) throw new KernelError('bad_request', `无效的条款类型：${String(op.kind)}`);
          if (op.kind === 'observations' && op.promote) throw new KernelError('bad_request', 'observations 条款不可直接晋升为 stable，请使用 strengths / weaknesses / cautions');
          const text = checkProfileText(op.text, PROFILE_LIMITS.CLAIM_MAX_LEN, '画像条款', { projectDirs: [task.projectDir] });
          const ids = this.validateEvidence(task, profileKey, op.evidenceRecordIds, strict, true);
          if (op.promote) requireStable(ids);
          const c: StoredClaim = {
            id: newId('clm'),
            profileKey,
            kind: op.kind,
            text,
            status: op.promote ? 'stable' : 'observation',
            evidenceRecordIds: ids,
            lastEvidenceAt: distinct(ids).last,
            createdAt: now,
            updatedAt: now,
          };
          claims.set(c.id, c);
          ids.forEach((i) => evidence.add(i));
          diff.push({ op: 'add', kind: op.kind, before: null, after: text, statusBefore: null, statusAfter: c.status });
          break;
        }
        case 'update':
        case 'promote': {
          const c = getClaim(op.claimId), before = { ...c };
          if (op.op === 'update' && op.text !== undefined) c.text = checkProfileText(op.text, PROFILE_LIMITS.CLAIM_MAX_LEN, '画像条款', { projectDirs: [task.projectDir] });
          mergeEvidence(c, op.evidenceRecordIds);
          if (op.op === 'promote') {
            if (c.kind === 'observations') {
              throw new KernelError('bad_request', 'observations 条款不可晋升为 stable，请归档并在 strengths / weaknesses / cautions 新建稳定条款');
            }
            this.validateEvidence(task, profileKey, c.evidenceRecordIds, strict, true);
            requireStable(c.evidenceRecordIds);
            c.status = 'stable';
          }
          c.lastEvidenceAt = distinct(c.evidenceRecordIds).last ?? c.lastEvidenceAt;
          c.updatedAt = now;
          diff.push({ op: op.op, kind: c.kind, before: before.text, after: c.text, statusBefore: view(before), statusAfter: c.status });
          break;
        }
        case 'archive': {
          const c = getClaim(op.claimId);
          const before = { ...c };
          c.status = 'archived';
          c.updatedAt = now;
          diff.push({ op: 'archive', kind: c.kind, before: before.text, after: null, statusBefore: view(before), statusAfter: 'archived' });
          break;
        }
        default: throw new KernelError('bad_request', `无效的操作：${String((op as { op?: unknown }).op)}`);
      }
    }
    for (const kind of PROFILE_CLAIM_KINDS) {
      const active = [...claims.values()].filter((c) => c.kind === kind && c.status !== 'archived').length;
      if (active > PROFILE_CLAIM_LIMITS[kind]) throw new KernelError('conflict', `「${kind}」条款最多 ${PROFILE_CLAIM_LIMITS[kind]} 条（变更后为 ${active} 条），请先归档旧条款`);
    }
    return { claims: [...claims.values()], diff, evidence: [...evidence] };
  }

  private parseOps(raw: unknown): ProfileUpdateOp[] {
    if (!Array.isArray(raw) || raw.length === 0) throw new KernelError('bad_request', 'ops 至少包含 1 项');
    if (raw.length > 8) throw new KernelError('bad_request', '单次提议最多 8 项变更');
    return raw.map((o, i) => {
      if (!o || typeof o !== 'object') throw new KernelError('bad_request', `ops[${i}] 必须是对象`);
      return o as ProfileUpdateOp;
    });
  }

  proposeProfileUpdate(taskId: TaskId, leadSeat: Seat, args: Record<string, unknown>) {
    const task = assertLeadSeat(this.store, taskId, leadSeat);
    const profileKey = this.profileKeyFromArgs(args);
    const rationale = typeof args.rationale === 'string' ? args.rationale.trim() : '';
    if (rationale.length < 4) throw new KernelError('bad_request', '请写明提议理由（rationale）');
    checkProfileText(rationale, 200, '提议理由', { projectDirs: [task.projectDir] });
    const ops = this.parseOps(args.ops);
    const now = this.deps.now();
    const baseRev = this.store.talent.latestRevision(profileKey);
    const fullAccess = isLeadFullAccess(this.store, taskId);
    // Evidence must already be confirmed and belong to the same profileKey before applying or proposing an L3 claim.
    const { claims, diff, evidence } = this.applyOps(task, profileKey, ops, true, now);
    this.deps.flushSegment(taskId, leadSeat.id);
    if (fullAccess) {
      let appliedRev = baseRev;
      let ev!: BoardRecord;
      this.store.tx(() => {
        this.store.talent.replaceClaims(profileKey, claims);
        appliedRev = this.store.talent.insertRevision({ profileKey, actor: 'lead', note: `自动更新（完全放行）：${rationale}`, taskId, proposalSeq: null, snapshot: claims, createdAt: now });
        this.deps.roster.markMirrorDirty();
        const payload: ProfileUpdateProposalPayload = {
          type: 'profile_update_proposal', status: 'approved', profileKey, baseRev, rationale, ops, diff, evidenceRecordIds: evidence, decidedAt: now, appliedRev,
        };
        ev = this.store.gates.appendGate({
          taskId, from: { kind: 'seat', seatId: leadSeat.id }, fromSnapshot: fromSnapshotOf(leadSeat),
          body: `已自动更新模型画像（${profileKey}，r${appliedRev}，${diff.length} 项）：${rationale}`, payload, createdAt: now,
        });
      });
      this.deps.emit('board/appended', { event: ev });
      publishTalentUpdate(this.deps, 'claims', [profileKey]);
      return { gateSeq: ev.seq, status: 'auto_approved', profileKey, rev: appliedRev, diff };
    }
    const payload: ProfileUpdateProposalPayload = { type: 'profile_update_proposal', status: 'pending', profileKey, baseRev, rationale, ops, diff, evidenceRecordIds: evidence };
    const ev = this.store.gates.appendGate({
      taskId, from: { kind: 'seat', seatId: leadSeat.id }, fromSnapshot: fromSnapshotOf(leadSeat),
      body: `模型画像变更提议（${profileKey}，${diff.length} 项）：${rationale}`, payload, createdAt: now,
    });
    this.deps.emit('board/appended', { event: ev });
    return { gateSeq: ev.seq, status: 'pending_user_approval', profileKey, diff };
  }

  decideProfileProposal(params: { taskId: TaskId; gateSeq: BoardSeq; decision: 'approve' | 'reject' }): ProfileProposalDecisionResult {
    const { taskId, gateSeq, decision } = params;
    const task = requireTask(this.store, taskId);
    const gate = this.store.gates.getGateEvent(taskId, gateSeq);
    const payload = gate?.payload as ProfileUpdateProposalPayload | null;
    if (gate?.kind !== 'gate' || payload?.type !== 'profile_update_proposal') throw new KernelError('not_found', `画像变更提议 #${gateSeq} 不存在`);
    if (payload.status !== 'pending') throw new KernelError('conflict', `画像变更提议 #${gateSeq} 已${payload.status === 'approved' ? '批准' : '拒绝'}`);
    if (decision !== 'approve' && decision !== 'reject') throw new KernelError('bad_request', `无效的 decision：${String(decision)}`);
    const now = this.deps.now();
    let rev: number | null = null;
    this.store.tx(() => {
      if (decision === 'approve') {
        const curRev = this.store.talent.latestRevision(payload.profileKey);
        if (payload.baseRev !== undefined && curRev !== payload.baseRev) {
          throw new KernelError('conflict', `模型画像 ${payload.profileKey} 在提议后已更新至 r${curRev}（提议基线为 r${payload.baseRev}），旧差异已过时；请基于最新画像重新提议后再确认`);
        }
        const { claims } = this.applyOps(task, payload.profileKey, payload.ops, true, now);
        this.store.talent.replaceClaims(payload.profileKey, claims);
        rev = this.store.talent.insertRevision({ profileKey: payload.profileKey, actor: 'user', note: `批准提议 #${gateSeq}：${payload.rationale}`, taskId, proposalSeq: gateSeq, snapshot: claims, createdAt: now });
        this.deps.roster.markMirrorDirty();
      }
      this.store.gates.updatePayload(taskId, gateSeq, { ...payload, status: decision === 'approve' ? 'approved' : 'rejected', decidedAt: now, ...(rev !== null ? { appliedRev: rev } : {}) } satisfies ProfileUpdateProposalPayload);
    });
    this.deps.emit('board/updated', { event: this.store.gates.getGateEvent(taskId, gateSeq)! });
    if (rev !== null) publishTalentUpdate(this.deps, 'claims', [payload.profileKey]);
    return { gateSeq, decision, profileKey: payload.profileKey, rev, claims: this.store.talent.claimsOf(payload.profileKey).map((c) => claimView(this.store, c, now)) };
  }

  rollbackProfileRevision(params: { profileKey: string; rev: number }): ProfileRollbackResult {
    const profileKey = this.parseKeyOrThrow(params.profileKey);
    const { rev } = params;
    const latest = this.store.talent.latestRevision(profileKey);
    if (!Number.isSafeInteger(rev) || rev < 0 || rev > latest) throw new KernelError('bad_request', `版本 r${String(rev)} 不存在（当前最新 r${latest}）`);
    if (rev === latest) throw new KernelError('conflict', `r${rev} 已是当前版本`);
    const snapshot = rev === 0 ? [] : this.store.talent.revision(profileKey, rev)?.snapshot;
    if (!snapshot) throw new KernelError('not_found', `版本 r${rev} 不存在`);
    const now = this.deps.now();
    // Reconcile restored claims against live confirmed evidence so rollback can never resurrect revoked records or bypass distinctTasks>=2.
    const reconciled = snapshot.map((c) => this.reconcileClaim(profileKey, c, now, 'confirmed').claim);
    const newRev = this.store.tx(() => {
      this.store.talent.replaceClaims(profileKey, reconciled);
      const r = this.store.talent.insertRevision({ profileKey, actor: 'user', note: `回滚到 r${rev}`, taskId: null, proposalSeq: null, snapshot: reconciled, createdAt: now });
      this.deps.roster.markMirrorDirty();
      return r;
    });
    publishTalentUpdate(this.deps, 'claims', [profileKey]);
    return { profileKey, rev: newRev, restoredFromRev: rev, claims: this.store.talent.claimsOf(profileKey).map((c) => claimView(this.store, c, now)) };
  }

  // ---------------------------------------------------------------- queries

  listProfiles(): TalentProfileListResult {
    const now = this.deps.now();
    const candidates = this.store.talent.candidates();
    const keys = new Set(knownProfileKeys(this.store));
    for (const c of candidates) if (c.strengths || c.weaknesses) keys.add(profileKeyOf(c.model.backend, c.model.modelId));
    const mirror = this.deps.roster.flushMirrorIfNeeded();
    return { profiles: [...keys].sort().map((k) => buildProfileSummary(this.store, k, now, candidates)), mirror };
  }

  getProfile(profileKey: string): ModelProfileDetail {
    const key = this.parseKeyOrThrow(profileKey);
    const now = this.deps.now();
    this.deps.roster.flushMirrorIfNeeded();
    const summary = buildProfileSummary(this.store, key, now);
    return {
      ...summary,
      execution: executionByProfile(this.store, [key], now).get(key) ?? [],
      recentRecords: this.store.talent.fieldRecordsFiltered({ status: 'confirmed', profileKey: key }).reverse().slice(0, 20),
      revisions: this.store.talent.revisionsOf(key).map((r) => ({ rev: r.rev, actor: r.actor, note: r.note, taskId: r.taskId, proposalSeq: r.proposalSeq, claimCount: r.snapshot.filter((c) => c.status !== 'archived').length, createdAt: r.createdAt })),
    };
  }

  /** talent_profile_get: list all known profiles (when model omitted) or read one model's slices, claims and L1 evidence. */
  mcpProfileGet(args: Record<string, unknown>) {
    const hasKey = typeof args.profileKey === 'string' && args.profileKey.trim().length > 0;
    const hasPair = (typeof args.backend === 'string' && args.backend.trim().length > 0)
      || (typeof args.modelId === 'string' && args.modelId.trim().length > 0);
    if (!hasKey && !hasPair) {
      if (args.recordLimit !== undefined || args.recordIds !== undefined) {
        throw new KernelError('bad_request', '指定 recordLimit 或 recordIds 时请提供 profileKey（backend::modelId）或 backend + modelId');
      }
      const { profiles } = this.listProfiles();
      return {
        profiles: profiles.map((p) => ({
          profileKey: p.profileKey, confidence: p.confidence, totals: p.totals,
          activeClaims: p.claims.filter((c) => c.status !== 'archived').length, latestRev: p.latestRev,
        })),
      };
    }
    const key = this.profileKeyFromArgs(args);
    const detail = this.getProfile(key);
    const recordLimit = typeof args.recordLimit === 'number' && Number.isFinite(args.recordLimit)
      ? Math.min(Math.max(Math.trunc(args.recordLimit), 1), 50) : 8;
    const formatRec = (r: FieldRecord) => ({
      id: r.id, taskLabel: r.taskLabel, effort: r.effort, roleCategory: r.roleCategory, summary: r.summary,
      attributionQuality: r.attributionQuality, confounders: r.confounders, metrics: r.metrics,
    });
    const allConfirmed = this.store.talent.fieldRecordsFiltered({ status: 'confirmed', profileKey: key }).reverse();
    const recentRecords = allConfirmed.slice(0, recordLimit).map(formatRec);
    const rawIds = Array.isArray(args.recordIds) ? [...new Set(args.recordIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim()))].slice(0, 20) : [];
    let requestedRecords: ReturnType<typeof formatRec>[] | undefined;
    let missingRecordIds: string[] | undefined;
    if (rawIds.length > 0) {
      requestedRecords = [];
      const missing: string[] = [];
      for (const id of rawIds) {
        const rec = this.store.talent.fieldRecord(id as FieldRecordId);
        if (rec && rec.status === 'confirmed' && rec.profileKey === key) requestedRecords.push(formatRec(rec));
        else missing.push(id);
      }
      if (missing.length > 0) missingRecordIds = missing;
    }
    return {
      profileKey: detail.profileKey, confidence: detail.confidence, totals: detail.totals, slices: detail.slices, execution: detail.execution,
      claims: detail.claims.filter((c) => c.status !== 'archived').map((c) => ({ id: c.id, kind: c.kind, text: c.text, status: c.status, distinctTasks: c.distinctTasks, scopeNote: c.scopeNote, evidenceRecordIds: c.evidenceRecordIds })),
      prior: detail.prior,
      recentRecords,
      totalConfirmedRecords: allConfirmed.length,
      ...(requestedRecords ? { requestedRecords } : {}),
      ...(missingRecordIds ? { missingRecordIds } : {}),
      latestRev: detail.latestRev,
    };
  }

  /** Attach a compact résumé line to every model in a check_resources result. */
  attachProfiles<T extends { backends: Array<{ backend: BackendKind; models: Array<{ modelId: string }> }> }>(result: T, include: boolean): T {
    if (!include) return result;
    const now = this.deps.now();
    const candidates = this.store.talent.candidates();
    const keys = new Set(result.backends.flatMap((b) => b.models.map((m) => profileKeyOf(b.backend, m.modelId))));
    const executions = executionByProfile(this.store, [...keys], now);
    const cache = new Map<string, string>();
    const lineOf = (backend: BackendKind, modelId: string) => {
      const key = profileKeyOf(backend, modelId);
      if (!cache.has(key)) cache.set(key, compactProfileLine(buildProfileSummary(this.store, key, now, candidates), executions.get(key)));
      return cache.get(key)!;
    };
    return {
      ...result,
      backends: result.backends.map((b) => ({ ...b, models: b.models.map((m) => ({ ...m, profile: lineOf(b.backend, m.modelId) })) })),
    };
  }
}
