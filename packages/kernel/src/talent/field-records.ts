import {
  PROFILE_LIMITS, type BoardRecord, type BoardSeq, type ExpectedFieldRecordDraft, type FieldRecord,
  type FieldRecordAutoConfirmedPayload, type FieldRecordBatchDecision, type FieldRecordBatchDecisionResult,
  type FieldRecordBatchGatePayload, type FieldRecordBatchItemDecision, type FieldRecordId, type FieldRecordListParams,
  type FieldRecordRevokeResult, type RosterMirrorResolveResult, type Seat, type SeatId, type TaskId,
} from '@swarmide/shared';
import type { Store } from '../db/store';
import { KernelError } from '../errors';
import { fromSnapshotOf, isLeadFullAccess, requireTask } from '../util/lookups';
import { checkProfileText } from './guard';
import { diffRecordsFromBaseline, inspectManagedConflict, normalizeRecordSummaryForMirror, recordMirrorConflict } from './mirror';
import { activeSpanOf, assertLeadSeat, publishTalentUpdate, type TalentServiceDeps } from './ports';
import type { ProfileClaims } from './profile-claims';
import { buildFieldRecord } from './records';

export class FieldRecords {
  constructor(
    private readonly deps: TalentServiceDeps,
    private readonly claims: Pick<ProfileClaims, 'cascadeEvidence'>,
  ) {}

  private get store(): Store { return this.deps.store; }

  private resolveAnySeat(taskId: TaskId, handleOrId: string): Seat {
    const clean = String(handleOrId ?? '').replace(/^@/, '').trim();
    if (!clean) throw new KernelError('bad_request', '请提供 seatHandle');
    const byId = this.store.tasks.getSeat(taskId, clean as SeatId);
    if (byId) return byId;
    const matches = this.store.tasks.listSeats(taskId).filter((s) => s.handle === clean && s.lifecycle !== 'proposed');
    const seat = matches.find((s) => s.lifecycle !== 'dismissed') ?? matches.at(-1);
    if (!seat) throw new KernelError('not_found', `任务中没有成员 @${clean}`);
    return seat;
  }

  submitFieldRecords(taskId: TaskId, leadSeat: Seat, args: Record<string, unknown>) {
    const task = assertLeadSeat(this.store, taskId, leadSeat);
    const raw = Array.isArray(args.records) ? args.records : [];
    if (raw.length === 0) throw new KernelError('bad_request', 'records 至少包含 1 条');
    if (raw.length > PROFILE_LIMITS.MAX_RECORDS_PER_SUBMIT) throw new KernelError('bad_request', `单次最多提交 ${PROFILE_LIMITS.MAX_RECORDS_PER_SUBMIT} 条`);
    const fullAccess = isLeadFullAccess(this.store, taskId);
    const now = this.deps.now();
    const inputs = raw.map((r, i) => {
      if (!r || typeof r !== 'object') throw new KernelError('bad_request', `records[${i}] 必须是对象`);
      const item = r as Record<string, unknown>;
      if (item.roleCategory === 'lead') throw new KernelError('bad_request', '成员实测记录不能使用 roleCategory = lead');
      const seat = this.resolveAnySeat(taskId, String(item.seatHandle ?? ''));
      if (seat.id === task.leadSeatId || seat.role === 'lead') {
        throw new KernelError('bad_request', '主控不能给自身座位写定性评价；如需评价主控，请由用户在应用内填写');
      }
      return { item, seat };
    });

    this.deps.flushSegment(taskId, leadSeat.id);
    const results: Array<{ record: FieldRecord; outcome: 'created' | 'updated' | 'deduplicated' | 'skipped'; reason?: string }> = [];
    let boardEvent: BoardRecord | null = null;
    const updatedGates = new Map<BoardSeq, BoardRecord>();
    this.store.tx(() => {
      const upgradedBatchSeqs = new Set<BoardSeq>();
      for (const { item, seat } of inputs) {
        const built = buildFieldRecord(this.store, {
          task, seat, summary: String(item.summary ?? ''), evaluator: 'lead', status: fullAccess ? 'confirmed' : 'draft',
          segmentId: typeof item.segmentId === 'string' ? item.segmentId : null, roleCategory: item.roleCategory, confounders: item.confounders,
          requireSubstantive: true, activeSpan: activeSpanOf(this.deps, seat.id), now,
        });
        const existing = built.dedupeKey ? this.store.talent.fieldRecordByDedupeKey(built.dedupeKey) : null;
        if (!existing) {
          this.store.talent.insertFieldRecord(built);
          results.push({ record: this.store.talent.fieldRecord(built.id)!, outcome: 'created' });
        } else {
          const sameContent =
            existing.summary === built.summary &&
            existing.roleCategory === built.roleCategory &&
            JSON.stringify(existing.confounders) === JSON.stringify(built.confounders);
          if (existing.status === 'confirmed' && sameContent) {
            results.push({ record: existing, outcome: 'deduplicated' });
          } else {
            if (fullAccess && existing.batchSeq && existing.status === 'draft') upgradedBatchSeqs.add(existing.batchSeq);
            this.store.talent.updateFieldRecord(existing.id, {
              summary: built.summary, metrics: built.metrics, confounders: built.confounders, roleCategory: built.roleCategory,
              attributionQuality: built.attributionQuality, taskLabel: built.taskLabel,
              status: fullAccess ? 'confirmed' : 'draft', revokedAt: null, revokeReason: null,
              ...(fullAccess ? { decidedAt: now } : {}),
            });
            results.push({ record: this.store.talent.fieldRecord(existing.id)!, outcome: 'updated' });
          }
        }
      }
      const touched = dedupeRecords(
        results.filter((r) => r.outcome === 'created' || r.outcome === 'updated').map((r) => this.store.talent.fieldRecord(r.record.id)!),
      );
      if (!touched.length) return;
      if (fullAccess) {
        const payload: FieldRecordAutoConfirmedPayload = {
          type: 'field_record_auto_confirmed', recordIds: touched.map((r) => r.id),
          records: touched.map((r) => ({ id: r.id, seatHandle: r.seatHandle, summary: r.summary, profileKey: r.profileKey, effort: r.effort, roleCategory: r.roleCategory })),
          undo: { method: 'fieldRecord/revoke', params: { recordIds: touched.map((r) => r.id) } },
        };
        // Informational only: no delivery, so nobody is woken up; the UI offers one-click undo from the payload.
        boardEvent = this.store.board.appendEvent({
          taskId, kind: 'system', from: { kind: 'seat', seatId: leadSeat.id }, fromSnapshot: fromSnapshotOf(leadSeat),
          body: `已自动记录 ${touched.length} 条模型实测（完全放行模式，可一键撤销）：${touched.map((r) => `@${r.seatHandle}`).join('、')}`,
          payload, createdAt: now,
        });
        for (const r of touched) this.store.talent.updateFieldRecord(r.id, { batchSeq: boardEvent.seq });
        for (const oldSeq of upgradedBatchSeqs) {
          this.refreshRecordEventPayload(taskId, oldSeq, now);
          const updated = this.store.board.getEvent(taskId, oldSeq);
          if (updated) updatedGates.set(oldSeq, updated);
        }
        this.deps.roster.markMirrorDirty();
      } else {
        const pending = this.store.gates.pendingGates(taskId, ['field_record_batch']).at(-1);
        if (pending) {
          const prev = pending.payload as FieldRecordBatchGatePayload;
          const ids = new Set(touched.map((r) => r.id));
          const records = dedupeRecords([...prev.records.filter((r) => !ids.has(r.id)), ...touched]);
          for (const r of touched) this.store.talent.updateFieldRecord(r.id, { batchSeq: pending.seq });
          this.store.gates.updatePayload(taskId, pending.seq, { ...prev, records: records.map((r) => this.store.talent.fieldRecord(r.id) ?? r) } satisfies FieldRecordBatchGatePayload);
          const updated = this.store.gates.getGateEvent(taskId, pending.seq);
          if (updated) updatedGates.set(pending.seq, updated);
        } else {
          const payload: FieldRecordBatchGatePayload = { type: 'field_record_batch', status: 'pending', records: touched };
          boardEvent = this.store.gates.appendGate({
            taskId, from: { kind: 'seat', seatId: leadSeat.id }, fromSnapshot: fromSnapshotOf(leadSeat),
            body: `模型实测记录待确认（${touched.length} 条）：${touched.map((r) => `@${r.seatHandle}`).join('、')}`,
            payload, createdAt: now,
          });
          for (const r of touched) this.store.talent.updateFieldRecord(r.id, { batchSeq: boardEvent.seq });
          this.store.gates.updatePayload(taskId, boardEvent.seq, { ...payload, records: touched.map((r) => this.store.talent.fieldRecord(r.id)!) });
          boardEvent = this.store.gates.getGateEvent(taskId, boardEvent.seq);
        }
      }
    });
    if (boardEvent) this.deps.emit('board/appended', { event: boardEvent });
    for (const ev of updatedGates.values()) this.deps.emit('board/updated', { event: ev });
    if (fullAccess && boardEvent) this.afterRecordsChanged(results.map((r) => r.record.profileKey));
    const seq = (boardEvent as BoardRecord | null)?.seq ?? [...updatedGates.keys()].at(-1) ?? null;
    return {
      mode: fullAccess ? 'auto_confirmed' : 'pending_user_confirmation',
      ...(seq !== null ? { seq } : {}),
      records: results.map(({ record, outcome, reason }) => ({
        id: record.id, seatHandle: record.seatHandle, profileKey: record.profileKey, effort: record.effort, roleCategory: record.roleCategory,
        segmentId: record.segmentId, status: this.store.talent.fieldRecord(record.id)?.status ?? record.status, attributionQuality: record.attributionQuality,
        confounders: record.confounders, outcome, ...(reason ? { reason } : {}),
      })),
    };
  }

  // ---------------------------------------------------------------- L1 decisions (RPC)

  listFieldRecords(params: FieldRecordListParams = {}): FieldRecord[] {
    return this.deps.roster.listFieldRecords(params);
  }

  decideFieldRecordBatch(params: {
    taskId: TaskId;
    gateSeq: BoardSeq;
    decision?: FieldRecordBatchDecision;
    items?: FieldRecordBatchItemDecision[];
    expectedDrafts?: ExpectedFieldRecordDraft[];
  }): FieldRecordBatchDecisionResult {
    const { taskId, gateSeq } = params;
    if (params.decision !== undefined && params.decision !== 'confirm_all' && params.decision !== 'ignore_all') {
      throw new KernelError('bad_request', `无效的 decision：${String(params.decision)}`);
    }
    let expectedMap: Map<FieldRecordId, string> | null = null;
    if (params.expectedDrafts !== undefined) {
      if (!Array.isArray(params.expectedDrafts)) throw new KernelError('bad_request', 'expectedDrafts 必须是数组');
      expectedMap = new Map();
      for (const d of params.expectedDrafts) {
        if (!d || typeof d !== 'object' || typeof d.recordId !== 'string' || !d.recordId || typeof d.summary !== 'string') {
          throw new KernelError('bad_request', 'expectedDrafts 每项必须包含 recordId 与 summary');
        }
        const prev = expectedMap.get(d.recordId as FieldRecordId);
        if (prev !== undefined) {
          if (prev !== d.summary) {
            throw new KernelError('bad_request', `expectedDrafts 中包含重复且摘要冲突的 recordId：${d.recordId}`);
          }
          continue;
        }
        expectedMap.set(d.recordId as FieldRecordId, d.summary);
      }
    }
    const items = new Map((params.items ?? []).map((i) => [i.recordId, i]));
    for (const i of items.values()) {
      if (i.action !== 'confirm' && i.action !== 'ignore') throw new KernelError('bad_request', `无效的 action：${String(i.action)}`);
    }
    const now = this.deps.now();
    const confirmed: FieldRecord[] = [], ignored: FieldRecord[] = [];
    // Run gate read, optimistic expectedDrafts verification, text validation, and mutations in ONE SQLite transaction (zero writes on conflict).
    this.store.tx(() => {
      const task = requireTask(this.store, taskId);
      const gate = this.store.gates.getGateEvent(taskId, gateSeq);
      const payload = gate?.payload as FieldRecordBatchGatePayload | null;
      if (gate?.kind !== 'gate' || payload?.type !== 'field_record_batch') throw new KernelError('not_found', `实测记录确认卡 #${gateSeq} 不存在`);
      if (payload.status !== 'pending') throw new KernelError('conflict', `实测记录确认卡 #${gateSeq} 已处理`);
      const uniqueRecords = dedupeRecords(payload.records);
      for (const i of items.values()) {
        if (!uniqueRecords.some((r) => r.id === i.recordId)) throw new KernelError('bad_request', `记录 ${i.recordId} 不属于确认卡 #${gateSeq}`);
      }
      if (expectedMap !== null) {
        const currentDrafts = new Map<FieldRecordId, FieldRecord>();
        for (const r of uniqueRecords) {
          const cur = this.store.talent.fieldRecord(r.id);
          if (cur && cur.status === 'draft') currentDrafts.set(cur.id, cur);
        }
        if (currentDrafts.size !== expectedMap.size) {
          throw new KernelError('conflict', `实测记录确认卡 #${gateSeq} 的待确认草稿集合已变化，请刷新确认卡后重新确认`);
        }
        for (const [id, cur] of currentDrafts) {
          if (!expectedMap.has(id) || expectedMap.get(id) !== cur.summary) {
            throw new KernelError('conflict', `实测记录确认卡 #${gateSeq} 中的草稿内容已变化，请刷新确认卡后重新确认`);
          }
        }
      }
      const plan = uniqueRecords.map((r) => {
        const item = items.get(r.id);
        const action = item?.action ?? (params.decision === 'ignore_all' ? 'ignore' : 'confirm');
        const cur = this.store.talent.fieldRecord(r.id);
        // Always validate the final published summary on confirm (even when no edit was supplied).
        const summary = action === 'confirm' && cur?.status === 'draft'
          ? checkProfileText(item?.summary ?? cur.summary, PROFILE_LIMITS.SUMMARY_MAX_LEN, '实测摘要', { projectDirs: [task.projectDir] })
          : undefined;
        return { id: r.id, action, summary };
      });
      for (const p of plan) {
        const cur = this.store.talent.fieldRecord(p.id);
        if (!cur || cur.status !== 'draft') continue;
        this.store.talent.updateFieldRecord(p.id, { status: p.action === 'confirm' ? 'confirmed' : 'ignored', decidedAt: now, ...(p.summary !== undefined ? { summary: p.summary } : {}) });
        (p.action === 'confirm' ? confirmed : ignored).push(this.store.talent.fieldRecord(p.id)!);
      }
      this.store.gates.updatePayload(taskId, gateSeq, { ...payload, status: 'resolved', decidedAt: now, records: uniqueRecords.map((r) => this.store.talent.fieldRecord(r.id) ?? r) } satisfies FieldRecordBatchGatePayload);
      if (confirmed.length) this.deps.roster.markMirrorDirty();
    });
    this.deps.emit('board/updated', { event: this.store.gates.getGateEvent(taskId, gateSeq)! });
    if (confirmed.length) this.afterRecordsChanged(confirmed.map((r) => r.profileKey));
    return { gateSeq, confirmed, ignored };
  }

  confirmFieldRecord(id: FieldRecordId, edits?: { summary?: string }): FieldRecord {
    const now = this.deps.now();
    // Keep field_records update, mirror dirty mark, and batch gate refresh inside ONE SQLite transaction; flush mirror & emit only after commit.
    const rec = this.deps.roster.confirmFieldRecord(id, edits, (updated) => {
      if (updated.taskId && updated.batchSeq) this.refreshRecordEventPayload(updated.taskId, updated.batchSeq, now);
    });
    if (rec.taskId && rec.batchSeq) {
      const ev = this.store.board.getEvent(rec.taskId, rec.batchSeq);
      if (ev) this.deps.emit('board/updated', { event: ev });
    }
    this.deps.emit('talent/updated', { reason: 'records', profileKeys: rec.profileKey ? [rec.profileKey] : [] });
    return rec;
  }

  userCreateFieldRecord(params: { taskId: TaskId; seatId: SeatId; summary: string; roleCategory?: unknown; confounders?: unknown; segmentId?: string }): FieldRecord {
    const task = requireTask(this.store, params.taskId);
    const seat = this.store.tasks.getSeat(params.taskId, params.seatId);
    if (!seat) throw new KernelError('not_found', `seat ${params.seatId} not found in task ${params.taskId}`);
    const now = this.deps.now();
    const record = this.store.tx(() => {
      const built = buildFieldRecord(this.store, {
        task, seat, summary: params.summary, evaluator: 'user', status: 'confirmed', segmentId: params.segmentId ?? null,
        roleCategory: params.roleCategory, confounders: params.confounders, activeSpan: activeSpanOf(this.deps, seat.id), now,
      });
      const existing = built.dedupeKey ? this.store.talent.fieldRecordByDedupeKey(built.dedupeKey) : null;
      if (existing) return existing;
      this.store.talent.insertFieldRecord(built);
      this.deps.roster.markMirrorDirty();
      return this.store.talent.fieldRecord(built.id)!;
    });
    this.afterRecordsChanged([record.profileKey]);
    return record;
  }

  mcpRevokeFieldRecords(taskId: TaskId, leadSeat: Seat, args: Record<string, unknown>): FieldRecordRevokeResult {
    assertLeadSeat(this.store, taskId, leadSeat);
    const rawIds = Array.isArray(args.recordIds) ? args.recordIds.filter((v): v is FieldRecordId => typeof v === 'string' && v.trim().length > 0) : [];
    const seatHandle = typeof args.seatHandle === 'string' ? args.seatHandle.trim() : '';
    const targetTaskId = typeof args.taskId === 'string' && args.taskId.trim() ? args.taskId.trim() as TaskId : undefined;
    const reason = typeof args.reason === 'string' ? args.reason.trim() : undefined;
    const ids = new Set<FieldRecordId>(rawIds);
    if (seatHandle) {
      const seat = this.resolveAnySeat(taskId, seatHandle);
      for (const r of this.store.talent.fieldRecordsFiltered({ status: 'all', taskId })) {
        if (r.seatId === seat.id && (r.status === 'confirmed' || r.status === 'draft')) ids.add(r.id);
      }
    }
    this.deps.flushSegment(taskId, leadSeat.id);
    if (ids.size > 0) return this.revokeFieldRecords({ recordIds: [...ids], reason });
    if (targetTaskId) return this.revokeFieldRecords({ taskId: targetTaskId, reason });
    if (seatHandle) return { revoked: [], affectedProfiles: [] };
    return this.revokeFieldRecords({ taskId, reason });
  }

  revokeFieldRecords(params: { recordIds?: FieldRecordId[]; taskId?: TaskId; reason?: string }): FieldRecordRevokeResult {
    const ids = new Set<FieldRecordId>(params.recordIds ?? []);
    if (params.taskId) for (const r of this.store.talent.fieldRecordsFiltered({ status: 'all', taskId: params.taskId })) ids.add(r.id);
    if (!ids.size) throw new KernelError('bad_request', '请提供 recordIds 或 taskId');
    const now = this.deps.now();
    const revoked: FieldRecord[] = [];
    const affected = new Set<string>();
    const touchedEvents = new Map<string, { taskId: TaskId; seq: BoardSeq }>();
    this.store.tx(() => {
      for (const id of ids) {
        const r = this.store.talent.fieldRecord(id);
        if (!r) { if (params.recordIds?.includes(id)) throw new KernelError('not_found', `实测记录 ${id} 不存在`); continue; }
        if (r.status !== 'confirmed' && r.status !== 'draft') continue;
        this.store.talent.updateFieldRecord(id, { status: 'revoked', revokedAt: now, revokeReason: params.reason?.trim() || null });
        revoked.push(this.store.talent.fieldRecord(id)!);
        if (r.profileKey) affected.add(r.profileKey);
        if (r.taskId && r.batchSeq) touchedEvents.set(`${r.taskId}:${r.batchSeq}`, { taskId: r.taskId, seq: r.batchSeq });
      }
      for (const key of affected) this.claims.cascadeEvidence(key, now);
      for (const { taskId, seq } of touchedEvents.values()) this.refreshRecordEventPayload(taskId, seq, now);
      if (revoked.length) this.deps.roster.markMirrorDirty();
    });
    for (const { taskId, seq } of touchedEvents.values()) { const ev = this.store.board.getEvent(taskId, seq); if (ev) this.deps.emit('board/updated', { event: ev }); }
    if (revoked.length) this.afterRecordsChanged([...affected]);
    return { revoked, affectedProfiles: [...affected] };
  }

  private refreshRecordEventPayload(taskId: TaskId, seq: BoardSeq, now: number): void {
    const ev = this.store.board.getEvent(taskId, seq);
    const p = ev?.payload as (FieldRecordAutoConfirmedPayload | FieldRecordBatchGatePayload) | null;
    if (p?.type === 'field_record_batch') {
      const refreshed = dedupeRecords(p.records).map((r) => this.store.talent.fieldRecord(r.id) ?? r);
      const hasDrafts = refreshed.some((r) => r.status === 'draft');
      this.store.gates.updatePayload(taskId, seq, {
        ...p,
        records: refreshed,
        ...(p.status === 'pending' && !hasDrafts ? { status: 'resolved', decidedAt: now } : {}),
      } satisfies FieldRecordBatchGatePayload);
    }
  }

  private afterRecordsChanged(profileKeys: Array<string | null | undefined>): void { publishTalentUpdate(this.deps, 'records', profileKeys); }

  resolveMirrorConflict(strategy: 'overwrite' | 'import'): RosterMirrorResolveResult {
    if (strategy !== 'overwrite' && strategy !== 'import') throw new KernelError('bad_request', `无效的 strategy：${String(strategy)}`);
    const now = this.deps.now();
    let imported = 0;
    const skipped: string[] = [];
    if (strategy === 'import') {
      const inspected = inspectManagedConflict(this.store, this.deps.roster.filePath, now);
      if (inspected.missingBlocks) skipped.push('roster.md 缺少完整的内核托管区块，无法自动导入');
      if (inspected.profilesEdited) skipped.push('profiles 受控区块包含手工修改，自动导入仅支持 records 摘要编辑；请保留手改或选择 overwrite 覆盖');
      for (const line of inspected.unknownRecordLines) skipped.push(`无法识别的手写记录行（缺少 fr ID 标记）：${line.slice(0, 60)}`);

      // Step 1: Identify ONLY true baseline->disk summary edits and verify row identity / structure BEFORE touching SQLite.
      const toApply: Array<{ id: FieldRecordId; summary: string }> = [];
      if (skipped.length === 0) {
        const diff = diffRecordsFromBaseline(inspected.recordsBaseline, inspected.recordsDiskInner);
        if (!diff.ok) skipped.push(diff.reason);
        else {
          for (const edit of diff.changed) {
            const r = this.store.talent.fieldRecord(edit.id);
            if (!r || r.status !== 'confirmed') { skipped.push(`${edit.id}: 该记录在数据库中已不存在或非确认状态，无法导入`); continue; }
            const task = r.taskId ? this.store.tasks.getTask(r.taskId) : null;
            let validated: string;
            try { validated = checkProfileText(edit.diskSummary, PROFILE_LIMITS.SUMMARY_MAX_LEN, '实测摘要', { projectDirs: [task?.projectDir] }); }
            catch (err) { skipped.push(`${edit.id}: ${err instanceof Error ? err.message : String(err)}`); continue; }
            const dbNorm = normalizeRecordSummaryForMirror(r.summary), diskNorm = normalizeRecordSummaryForMirror(validated);
            if (dbNorm === diskNorm) continue;
            if (dbNorm !== edit.baseSummary) { skipped.push(`${edit.id}: 应用内与 roster.md 对同一记录进行了不同修改（双向分歧），已拒绝导入并保留冲突`); continue; }
            toApply.push({ id: edit.id, summary: validated });
          }
        }
      }

      // All-or-nothing: when ANY conflict / validation / identity / 3-way issue exists, perform ZERO DB writes and preserve disk.
      if (skipped.length > 0) {
        const message = `存在 ${skipped.length} 项无法自动导入的手工改动或冲突，未修改数据库，已保留 roster.md 原文与冲突状态（修正后可重试导入，或显式选择 overwrite 覆盖）。`;
        const mirror = recordMirrorConflict(this.store, this.deps.roster.filePath, now, message);
        return { mirror, imported: 0, skipped };
      }

      if (toApply.length > 0) {
        this.store.tx(() => {
          for (const item of toApply) {
            this.store.talent.updateFieldRecord(item.id, { summary: item.summary });
          }
          imported = toApply.length;
        });
      }
    }
    return { mirror: publishTalentUpdate(this.deps, 'mirror', [], true), imported, skipped };
  }
}
const dedupeRecords = (records: FieldRecord[]): FieldRecord[] => [...new Map(records.map((r) => [r.id, r])).values()];
