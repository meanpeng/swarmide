import {
  PROFILE_CLAIM_KINDS, PROFILE_CLAIM_LIMITS, PROFILE_LIMITS, ROLE_CATEGORY_LABEL,
  type BackendKind, type BoardEvent, type BoardSeq, type EventName, type ExpectedFieldRecordDraft, type FieldRecord, type FieldRecordAutoConfirmedPayload,
  type FieldRecordBatchDecision, type FieldRecordBatchDecisionResult, type FieldRecordBatchGatePayload, type FieldRecordBatchItemDecision,
  type FieldRecordId, type FieldRecordListParams, type FieldRecordRevokeResult, type ModelProfileDetail, type ModelRef, type ModelSegment,
  type ProfileClaimKind, type ProfileProposalDecisionResult, type ProfileRollbackResult, type ProfileUpdateDiffLine, type ProfileUpdateOp,
  type ProfileUpdateProposalPayload, type RosterMirrorResolveResult, type RpcEvents, type Seat, type SeatId, type Task,
  type TalentProfileListResult, type TaskId,
} from '@swarmide/shared';
import type { StoredClaim } from '../db/talent-repo';
import type { Store } from '../db/store';
import { KernelError } from '../errors';
import type { RosterSync } from '../roster/roster';
import { newId } from '../util/ids';
import { fromSnapshotOf, isLeadFullAccess } from '../orchestrator/context';
import { checkProfileText } from './guard';
import { parseProfileKey, profileKeyOf } from './keys';
import { computeSegmentMetrics, ensureSegments, type SegmentMetrics } from './metrics';
import { diffRecordsFromBaseline, inspectManagedConflict, normalizeRecordSummaryForMirror, recordMirrorConflict } from './mirror';
import { buildProfileSummary, claimView, compactProfileLine, evidenceStats, knownProfileKeys } from './profiles';
import { buildFieldRecord, dedupeKeyOf } from './records';

export interface TalentServiceDeps {
  readonly store: Store;
  readonly roster: RosterSync;
  now(): number;
  emit<E extends EventName>(event: E, payload: RpcEvents[E]): void;
  flushSegment(taskId: TaskId, seatId: SeatId): void;
  drainQueue(): void;
  /** Returns the active turn's pinned model, segment & live span ID when a seat is mid-turn in this process. */
  getActiveTurnModel?(seatId: SeatId): { segmentId: string | null; model: ModelRef; spanId?: string | null } | null;
}

export interface SegmentReport {
  seat: Seat;
  segment: ModelSegment;
  result: SegmentMetrics;
  recorded: boolean;
}

const OPEN_ASSIGNMENT_STATES = new Set(['briefed', 'working', 'in_review', 'changes_requested', 'escalated']);

export class TalentService {
  constructor(private readonly deps: TalentServiceDeps) {}

  private get store(): Store { return this.deps.store; }

  // ---------------------------------------------------------------- guards

  /** Résumé writes are a lead-only capability, checked against the stored seat, never the caller-claimed role. */
  private assertLeadSeat(taskId: TaskId, seat: Seat): Task {
    const task = this.store.getTask(taskId);
    if (!task) throw new KernelError('not_found', `task ${taskId} not found`);
    if (seat.role !== 'lead' || task.leadSeatId !== seat.id) throw new KernelError('bad_request', 'forbidden: 只有任务主控可以写入模型简历');
    return task;
  }

  private resolveAnySeat(taskId: TaskId, handleOrId: string): Seat {
    const clean = String(handleOrId ?? '').replace(/^@/, '').trim();
    if (!clean) throw new KernelError('bad_request', '请提供 seatHandle');
    const byId = this.store.getSeat(taskId, clean as SeatId);
    if (byId) return byId;
    const matches = this.store.listSeats(taskId).filter((s) => s.handle === clean && s.lifecycle !== 'proposed');
    const seat = matches.find((s) => s.lifecycle !== 'dismissed') ?? matches.at(-1);
    if (!seat) throw new KernelError('not_found', `任务中没有岗位 @${clean}`);
    return seat;
  }

  // ---------------------------------------------------------------- segment reports & closing checklist

  private activeSpanOf(seatId: SeatId) {
    const active = this.deps.getActiveTurnModel?.(seatId);
    return active?.spanId ? { spanId: active.spanId, segmentId: active.segmentId } : null;
  }

  segmentReports(task: Task): SegmentReport[] {
    const out: SegmentReport[] = [];
    const now = this.deps.now();
    for (const seat of this.store.listSeats(task.id)) {
      if (seat.role === 'lead' || seat.id === task.leadSeatId || seat.lifecycle === 'proposed') continue;
      const segments = ensureSegments(this.store, seat);
      const activeSpan = this.activeSpanOf(seat.id);
      for (const segment of segments) {
        const result = computeSegmentMetrics(this.store, task, seat, segment, segments, now, activeSpan);
        if (!result.substantive) continue;
        const recorded = Boolean(this.store.fieldRecordByDedupeKey(dedupeKeyOf('lead', task, segment, '')));
        out.push({ seat, segment, result, recorded });
      }
    }
    return out;
  }

  private describeReport(r: SegmentReport): string {
    const m = r.result.metrics;
    const facts: string[] = [];
    if (m.deliveries) facts.push(`交付 ${m.deliveries}（一次通过 ${m.firstPassDeliveries ?? 0}，质量返工 ${m.qualityReworkRounds ?? 0} 轮${m.integrationConflictRounds ? `，已剔除合入冲突 ${m.integrationConflictRounds} 轮` : ''}）`);
    if (m.mixedDeliveries) facts.push(`跨模接力交付 ${m.mixedDeliveries}（不计入成功率）`);
    if (m.verdictsGiven) facts.push(`审查 ${m.verdictsGiven} 次（阻断提出 ${m.blockersRaised ?? 0}，成立 ${m.blockersUpheld ?? 0}，仲裁降级 ${m.blockersArbitrated ?? 0}，缺项降级 ${m.blockersAutoDemoted ?? 0}${m.blockersWaived ? `，豁免 ${m.blockersWaived} 单列` : ''}）`);
    if (m.brainstormDrafts) facts.push(`脑暴方案 ${m.brainstormDrafts}`);
    if (m.reportsDone) facts.push(`完成汇报 ${m.reportsDone}`);
    facts.push(m.activeWorkMinutes === null || m.activeWorkMinutes === undefined ? '有效工时未知' : `有效工时 ${m.activeWorkMinutes} 分钟`);
    const tags = [...(r.result.mixedSwitch ? ['mixed_switch'] : []), ...r.result.autoConfounders];
    return `- @${r.seat.handle} · ${r.segment.profileKey}（${r.segment.effort ?? '默认档'}）· segmentId=${r.segment.id}：${facts.join('；')}${tags.length ? `；排除标签：${tags.join('、')}` : ''}`;
  }

  /** Model-evaluation part of the closing checklist; null when no member segment qualifies (zero reminders). */
  buildModelSection(task: Task): { text: string; segmentIds: string[] } | null {
    const pending = this.segmentReports(task).filter((r) => !r.recorded);
    if (!pending.length) return null;
    const lines = [
      `模型实测评估（${pending.length} 个成员模型段有实质工作，内核指标已就绪）：`,
      ...pending.map((r) => this.describeReport(r)),
      '确有可指导后续选型的模型行为观察时，用 submit_field_records 一次批量提交（每段 1 条，≤160 字；客观克制，写具体行为倾向、轮次/边界表现或适用条件，勿写空泛好评也勿强凑缺点；不写路径、项目名、链接或任务标题；需求变更/环境故障等干扰用 confounders 标注）；没有值得记的观察就跳过。已记成项目经验的踩坑，除非能归因到模型本身，不要再写进简历。主控不评价自身座位。',
    ];
    return { text: lines.join('\n'), segmentIds: pending.map((r) => r.segment.id) };
  }

  private collectL3ReviewCandidates(profileKeys: Iterable<string | null | undefined>): Array<{
    profileKey: string;
    confirmedRecords: number;
    distinctTasks: number;
    activeClaims: number;
    uncitedConfirmed: number;
    canPromoteStable: boolean;
  }> {
    const now = this.deps.now();
    const out: Array<{
      profileKey: string;
      confirmedRecords: number;
      distinctTasks: number;
      activeClaims: number;
      uncitedConfirmed: number;
      canPromoteStable: boolean;
    }> = [];
    for (const key of new Set(profileKeys)) {
      if (!key) continue;
      const confirmed = this.store.fieldRecordsFiltered({ status: 'confirmed', profileKey: key });
      if (!confirmed.length) continue;
      const summary = buildProfileSummary(this.store, key, now);
      const activeClaims = summary.claims.filter((c) => c.status !== 'archived');
      const cited = new Set(activeClaims.flatMap((c) => c.evidenceRecordIds));
      const uncitedConfirmed = confirmed.filter((r) => !cited.has(r.id)).length;
      const distinctTasks = new Set(confirmed.map((r) => r.taskId)).size;
      const hasObservation = activeClaims.some((c) => c.status === 'observation');
      if (activeClaims.length === 0 || (uncitedConfirmed > 0 && (distinctTasks >= 2 || hasObservation))) {
        out.push({
          profileKey: key,
          confirmedRecords: confirmed.length,
          distinctTasks,
          activeClaims: activeClaims.length,
          uncitedConfirmed,
          canPromoteStable: distinctTasks >= 2,
        });
      }
    }
    return out;
  }

  private formatL3CandidatesText(candidates: ReturnType<TalentService['collectL3ReviewCandidates']>): string {
    if (!candidates.length) return '模型简历总结（L3）：本任务涉及模型暂无待更新的跨任务结论，跳过。';
    const items = candidates.map((c) =>
      `- ${c.profileKey}：已确认实测 ${c.confirmedRecords} 条 / ${c.distinctTasks} 个任务，现有活跃结论 ${c.activeClaims} 条，未纳入新实测 ${c.uncitedConfirmed} 条${c.canPromoteStable ? '（满足 ≥2 任务稳定结论条件）' : '（可记单任务观察）'}`,
    );
    return [
      `模型简历总结（L3，${candidates.length} 个模型有新证据待核查）：`,
      ...items,
      '请先用 talent_profile_get 查看明细，确有跨任务稳定规律或值得保留的新观察时，用 propose_profile_update 更新或升格；无新增定论可跳过。',
    ].join('\n');
  }

  /** Unified closing checklist: 1. workspace experience gardening, 2. model evaluation, 3. L3 profile synthesis. */
  closingChecklist(task: Task, experienceHint: string | null): string | null {
    const reports = this.segmentReports(task);
    const model = this.buildModelSection(task);
    const l3Candidates = this.collectL3ReviewCandidates(reports.map((r) => r.segment.profileKey));
    if (!experienceHint && !model && !l3Candidates.length) return null;
    const parts = ['【统一收尾清单】按顺序处理：'];
    const expGapHint = '同时复盘本任务是否遇到跨任务可复用的暗坑、应急处置或用户偏好漏记（宁缺毋滥，有则补记 1 条，无则跳过）。';
    parts.push(`1. 工作区经验整理：${experienceHint ? `${experienceHint}\n${expGapHint}` : `本任务尚无已写入经验需清理。${expGapHint}`}`);
    parts.push(`2. ${model ? model.text : '模型实测评估：没有待评估的成员模型段，跳过。'}`);
    parts.push(`3. ${this.formatL3CandidatesText(l3Candidates)}`);
    parts.push('收尾完成后，请在给用户的最终汇报中用 2～3 行简明交代「经验整理、实测归档与简历更新」结果。');
    return parts.join('\n');
  }

  hasPendingModelEvaluation(task: Task): boolean { return this.segmentReports(task).some((r) => !r.recorded); }

  /**
   * Lightweight closing reminder for tasks without a code merge (brainstorm reveal / read-only work done).
   * Must run inside the caller's transaction so it reaches the lead in the same mailbox batch (no extra wake-up).
   * Task-level idempotency: the same set of unrecorded segments is never reminded twice.
   */
  appendNoMergeClosingHint(taskId: TaskId, trigger: 'brainstorm' | 'readonly_done'): BoardEvent | null {
    const task = this.store.getTask(taskId);
    if (!task || task.status === 'archived' || task.status === 'completed') return null;
    if (trigger === 'readonly_done' && this.hasOpenWork(task)) return null;
    const model = this.buildModelSection(task);
    if (!model) return null;
    const key = `closing_hint:${task.id}`;
    const signature = [...model.segmentIds].sort().join(',');
    const previous = new Set((this.store.getMeta(key) ?? '').split(',').filter(Boolean));
    if (model.segmentIds.every((id) => previous.has(id))) return null;
    this.store.setMeta(key, [...new Set([...previous, ...signature.split(',')])].join(','));
    const l3Candidates = this.collectL3ReviewCandidates(this.segmentReports(task).map((r) => r.segment.profileKey));
    const body = [
      `【轻量收尾提示】${trigger === 'brainstorm' ? '头脑风暴已揭晓' : '只读派活已全部完成'}，如本阶段已结束可顺带收尾：`,
      '1. 工作区经验整理：如有本任务新增经验，用 experience_search(currentTaskOnly=true) 复核精简；同时复盘是否有跨任务可复用的暗坑或用户偏好漏记。',
      `2. ${model.text}`,
      `3. ${this.formatL3CandidatesText(l3Candidates)}`,
    ].join('\n');
    const ev = this.store.appendEvent({
      taskId, kind: 'system', from: { kind: 'kernel' }, body,
      payload: { type: 'closing_checklist', trigger, segmentIds: model.segmentIds }, createdAt: this.deps.now(),
    });
    this.store.insertDelivery(taskId, ev.seq, task.leadSeatId, 'lead');
    return this.store.getEvent(taskId, ev.seq);
  }

  private hasOpenWork(task: Task): boolean {
    if (this.store.openBrainstorm(task.id)) return true;
    const reports = new Map<SeatId, number[]>();
    for (const a of this.store.assignmentsOf(task.id)) {
      if (!OPEN_ASSIGNMENT_STATES.has(a.state)) continue;
      const owner = this.store.getSeat(task.id, a.seatId);
      if (!owner || owner.lifecycle !== 'active') continue;
      if (!reports.has(a.seatId)) {
        reports.set(a.seatId, this.store.seatEventsOfKind(task.id, a.seatId, 'agent_message').filter((e) => e.payload?.type === 'report_done').map((e) => e.createdAt));
      }
      const reported = owner.access === 'read' && a.state !== 'in_review' && reports.get(a.seatId)!.some((t) => t >= a.createdAt);
      if (!reported) return true;
    }
    return false;
  }

  // ---------------------------------------------------------------- L1 submission (MCP)

  submitFieldRecords(taskId: TaskId, leadSeat: Seat, args: Record<string, unknown>) {
    const task = this.assertLeadSeat(taskId, leadSeat);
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
    let boardEvent: BoardEvent | null = null;
    const updatedGates = new Map<BoardSeq, BoardEvent>();
    this.store.tx(() => {
      const upgradedBatchSeqs = new Set<BoardSeq>();
      for (const { item, seat } of inputs) {
        const built = buildFieldRecord(this.store, {
          task, seat, summary: String(item.summary ?? ''), evaluator: 'lead', status: fullAccess ? 'confirmed' : 'draft',
          segmentId: typeof item.segmentId === 'string' ? item.segmentId : null, roleCategory: item.roleCategory, confounders: item.confounders,
          requireSubstantive: true, activeSpan: this.activeSpanOf(seat.id), now,
        });
        const existing = built.dedupeKey ? this.store.fieldRecordByDedupeKey(built.dedupeKey) : null;
        if (!existing) {
          this.store.insertFieldRecord(built);
          results.push({ record: this.store.fieldRecord(built.id)!, outcome: 'created' });
        } else {
          const sameContent =
            existing.summary === built.summary &&
            existing.roleCategory === built.roleCategory &&
            JSON.stringify(existing.confounders) === JSON.stringify(built.confounders);
          if (existing.status === 'confirmed' && sameContent) {
            results.push({ record: existing, outcome: 'deduplicated' });
          } else {
            if (fullAccess && existing.batchSeq && existing.status === 'draft') upgradedBatchSeqs.add(existing.batchSeq);
            const nextStatus = fullAccess ? 'confirmed' : 'draft';
            this.store.updateFieldRecord(existing.id, {
              summary: built.summary,
              metrics: built.metrics,
              confounders: built.confounders,
              roleCategory: built.roleCategory,
              attributionQuality: built.attributionQuality,
              taskLabel: built.taskLabel,
              status: nextStatus,
              revokedAt: null,
              revokeReason: null,
              ...(fullAccess ? { decidedAt: now } : {}),
            });
            results.push({ record: this.store.fieldRecord(existing.id)!, outcome: 'updated' });
          }
        }
      }
      const touched = dedupeRecords(
        results.filter((r) => r.outcome === 'created' || r.outcome === 'updated').map((r) => this.store.fieldRecord(r.record.id)!),
      );
      if (!touched.length) return;
      if (fullAccess) {
        const payload: FieldRecordAutoConfirmedPayload = {
          type: 'field_record_auto_confirmed', recordIds: touched.map((r) => r.id),
          records: touched.map((r) => ({ id: r.id, seatHandle: r.seatHandle, summary: r.summary, profileKey: r.profileKey, effort: r.effort, roleCategory: r.roleCategory })),
          undo: { method: 'fieldRecord/revoke', params: { recordIds: touched.map((r) => r.id) } },
        };
        // Informational only: no delivery, so nobody is woken up; the UI offers one-click undo from the payload.
        boardEvent = this.store.appendEvent({
          taskId, kind: 'system', from: { kind: 'seat', seatId: leadSeat.id }, fromSnapshot: fromSnapshotOf(leadSeat),
          body: `已自动记录 ${touched.length} 条模型实测（完全放行模式，可一键撤销）：${touched.map((r) => `@${r.seatHandle}`).join('、')}`,
          payload, createdAt: now,
        });
        for (const r of touched) this.store.updateFieldRecord(r.id, { batchSeq: boardEvent.seq });
        // Sync any prior pending field_record_batch gates whose drafts were just upgraded to confirmed.
        for (const oldSeq of upgradedBatchSeqs) {
          const oldEv = this.store.getEvent(taskId, oldSeq);
          const oldPayload = oldEv?.payload as FieldRecordBatchGatePayload | null;
          if (!oldEv || oldPayload?.type !== 'field_record_batch') continue;
          const refreshed = dedupeRecords(oldPayload.records).map((r) => this.store.fieldRecord(r.id) ?? r);
          const hasDrafts = refreshed.some((r) => r.status === 'draft');
          this.store.updateEventPayload(taskId, oldSeq, {
            ...oldPayload,
            records: refreshed,
            ...(hasDrafts ? {} : { status: 'resolved', decidedAt: now }),
          } satisfies FieldRecordBatchGatePayload);
          const updated = this.store.getEvent(taskId, oldSeq);
          if (updated) updatedGates.set(oldSeq, updated);
        }
        this.deps.roster.markMirrorDirty();
      } else {
        const pending = this.store.pendingGates(taskId, ['field_record_batch']).at(-1);
        if (pending) {
          const prev = pending.payload as FieldRecordBatchGatePayload;
          const ids = new Set(touched.map((r) => r.id));
          const records = dedupeRecords([...prev.records.filter((r) => !ids.has(r.id)), ...touched]);
          for (const r of touched) this.store.updateFieldRecord(r.id, { batchSeq: pending.seq });
          this.store.updateEventPayload(taskId, pending.seq, { ...prev, records: records.map((r) => this.store.fieldRecord(r.id) ?? r) } satisfies FieldRecordBatchGatePayload);
          const updated = this.store.getEvent(taskId, pending.seq);
          if (updated) updatedGates.set(pending.seq, updated);
        } else {
          const payload: FieldRecordBatchGatePayload = { type: 'field_record_batch', status: 'pending', records: touched };
          boardEvent = this.store.appendEvent({
            taskId, kind: 'gate', from: { kind: 'seat', seatId: leadSeat.id }, fromSnapshot: fromSnapshotOf(leadSeat),
            body: `模型实测记录待确认（${touched.length} 条）：${touched.map((r) => `@${r.seatHandle}`).join('、')}`,
            payload, createdAt: now,
          });
          for (const r of touched) this.store.updateFieldRecord(r.id, { batchSeq: boardEvent.seq });
          this.store.updateEventPayload(taskId, boardEvent.seq, { ...payload, records: touched.map((r) => this.store.fieldRecord(r.id)!) });
          boardEvent = this.store.getEvent(taskId, boardEvent.seq);
        }
      }
    });
    if (boardEvent) this.deps.emit('board/appended', { event: boardEvent });
    for (const ev of updatedGates.values()) this.deps.emit('board/updated', { event: ev });
    if (fullAccess && boardEvent) this.afterRecordsChanged(results.map((r) => r.record.profileKey));
    const seq = (boardEvent as BoardEvent | null)?.seq ?? [...updatedGates.keys()].at(-1) ?? null;
    const l3ReviewCandidates = fullAccess
      ? this.collectL3ReviewCandidates(results.filter((r) => r.outcome === 'created' || r.outcome === 'updated').map((r) => r.record.profileKey))
      : [];
    return {
      mode: fullAccess ? 'auto_confirmed' : 'pending_user_confirmation',
      ...(seq !== null ? { seq } : {}),
      records: results.map(({ record, outcome, reason }) => ({
        id: record.id, seatHandle: record.seatHandle, profileKey: record.profileKey, effort: record.effort, roleCategory: record.roleCategory,
        segmentId: record.segmentId, status: this.store.fieldRecord(record.id)?.status ?? record.status, attributionQuality: record.attributionQuality,
        confounders: record.confounders, outcome, ...(reason ? { reason } : {}),
      })),
      ...(l3ReviewCandidates.length
        ? {
            l3ReviewCandidates,
            profileUpdateHint: `以下模型已有新确认实测，建议用 talent_profile_get 核查并按需调用 propose_profile_update 更新/升格 L3 简历：${l3ReviewCandidates.map((c) => `${c.profileKey}（${c.confirmedRecords}条/${c.distinctTasks}任务，未纳入${c.uncitedConfirmed}条）`).join('；')}`,
          }
        : {}),
    };
  }

  draftFieldRecord(taskId: TaskId, leadSeat: Seat, args: Record<string, unknown>) {
    return this.submitFieldRecords(taskId, leadSeat, { records: [{ seatHandle: args.seatHandle, summary: args.summary }] });
  }

  // ---------------------------------------------------------------- L1 decisions (RPC)

  listFieldRecords(params: FieldRecordListParams = {}): FieldRecord[] {
    this.deps.roster.syncFromFile();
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
      const task = this.store.getTask(taskId);
      if (!task) throw new KernelError('not_found', `task ${taskId} not found`);
      const gate = this.store.getEvent(taskId, gateSeq);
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
          const cur = this.store.fieldRecord(r.id);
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
        const cur = this.store.fieldRecord(r.id);
        // Always validate the final published summary on confirm (even when no edit was supplied).
        const summary = action === 'confirm' && cur?.status === 'draft'
          ? checkProfileText(item?.summary ?? cur.summary, PROFILE_LIMITS.SUMMARY_MAX_LEN, '实测摘要', { projectDirs: [task.projectDir] })
          : undefined;
        return { id: r.id, action, summary };
      });
      for (const p of plan) {
        const cur = this.store.fieldRecord(p.id);
        if (!cur || cur.status !== 'draft') continue;
        this.store.updateFieldRecord(p.id, { status: p.action === 'confirm' ? 'confirmed' : 'ignored', decidedAt: now, ...(p.summary !== undefined ? { summary: p.summary } : {}) });
        (p.action === 'confirm' ? confirmed : ignored).push(this.store.fieldRecord(p.id)!);
      }
      this.store.updateEventPayload(taskId, gateSeq, { ...payload, status: 'resolved', decidedAt: now, records: uniqueRecords.map((r) => this.store.fieldRecord(r.id) ?? r) } satisfies FieldRecordBatchGatePayload);
      if (confirmed.length) this.deps.roster.markMirrorDirty();
    });
    this.deps.emit('board/updated', { event: this.store.getEvent(taskId, gateSeq)! });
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
      const ev = this.store.getEvent(rec.taskId, rec.batchSeq);
      if (ev) this.deps.emit('board/updated', { event: ev });
    }
    this.deps.emit('talent/updated', { reason: 'records', profileKeys: rec.profileKey ? [rec.profileKey] : [] });
    return rec;
  }

  userCreateFieldRecord(params: { taskId: TaskId; seatId: SeatId; summary: string; roleCategory?: unknown; confounders?: unknown; segmentId?: string }): FieldRecord {
    const task = this.store.getTask(params.taskId);
    if (!task) throw new KernelError('not_found', `task ${params.taskId} not found`);
    const seat = this.store.getSeat(params.taskId, params.seatId);
    if (!seat) throw new KernelError('not_found', `seat ${params.seatId} not found in task ${params.taskId}`);
    const now = this.deps.now();
    const record = this.store.tx(() => {
      const built = buildFieldRecord(this.store, {
        task, seat, summary: params.summary, evaluator: 'user', status: 'confirmed', segmentId: params.segmentId ?? null,
        roleCategory: params.roleCategory, confounders: params.confounders, activeSpan: this.activeSpanOf(seat.id), now,
      });
      const existing = built.dedupeKey ? this.store.fieldRecordByDedupeKey(built.dedupeKey) : null;
      if (existing) return existing;
      this.store.insertFieldRecord(built);
      this.deps.roster.markMirrorDirty();
      return this.store.fieldRecord(built.id)!;
    });
    this.afterRecordsChanged([record.profileKey]);
    return record;
  }

  mcpRevokeFieldRecords(taskId: TaskId, leadSeat: Seat, args: Record<string, unknown>): FieldRecordRevokeResult {
    this.assertLeadSeat(taskId, leadSeat);
    const rawIds = Array.isArray(args.recordIds) ? args.recordIds.filter((v): v is FieldRecordId => typeof v === 'string' && v.trim().length > 0) : [];
    const seatHandle = typeof args.seatHandle === 'string' ? args.seatHandle.trim() : '';
    const targetTaskId = typeof args.taskId === 'string' && args.taskId.trim() ? args.taskId.trim() as TaskId : undefined;
    const reason = typeof args.reason === 'string' ? args.reason.trim() : undefined;
    const ids = new Set<FieldRecordId>(rawIds);
    if (seatHandle) {
      const seat = this.resolveAnySeat(taskId, seatHandle);
      for (const r of this.store.fieldRecordsFiltered({ status: 'all', taskId })) {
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
    if (params.taskId) for (const r of this.store.fieldRecordsFiltered({ status: 'all', taskId: params.taskId })) ids.add(r.id);
    if (!ids.size) throw new KernelError('bad_request', '请提供 recordIds 或 taskId');
    const now = this.deps.now();
    const revoked: FieldRecord[] = [];
    const affected = new Set<string>();
    const touchedEvents = new Map<string, { taskId: TaskId; seq: BoardSeq }>();
    this.store.tx(() => {
      for (const id of ids) {
        const r = this.store.fieldRecord(id);
        if (!r) { if (params.recordIds?.includes(id)) throw new KernelError('not_found', `实测记录 ${id} 不存在`); continue; }
        if (r.status !== 'confirmed' && r.status !== 'draft') continue;
        this.store.updateFieldRecord(id, { status: 'revoked', revokedAt: now, revokeReason: params.reason?.trim() || null });
        revoked.push(this.store.fieldRecord(id)!);
        if (r.profileKey) affected.add(r.profileKey);
        if (r.taskId && r.batchSeq) touchedEvents.set(`${r.taskId}:${r.batchSeq}`, { taskId: r.taskId, seq: r.batchSeq });
      }
      for (const key of affected) this.cascadeEvidence(key, now);
      for (const { taskId, seq } of touchedEvents.values()) this.refreshRecordEventPayload(taskId, seq, now);
      if (revoked.length) this.deps.roster.markMirrorDirty();
    });
    for (const { taskId, seq } of touchedEvents.values()) { const ev = this.store.getEvent(taskId, seq); if (ev) this.deps.emit('board/updated', { event: ev }); }
    if (revoked.length) this.afterRecordsChanged([...affected]);
    return { revoked, affectedProfiles: [...affected] };
  }

  private refreshRecordEventPayload(taskId: TaskId, seq: BoardSeq, now: number): void {
    const ev = this.store.getEvent(taskId, seq);
    const p = ev?.payload as (FieldRecordAutoConfirmedPayload | FieldRecordBatchGatePayload) | null;
    if (!p) return;
    if (p.type === 'field_record_auto_confirmed') {
      const recordIds = [...new Set(p.recordIds)];
      const allRevoked = recordIds.every((id) => this.store.fieldRecord(id)?.status === 'revoked');
      const records = p.records?.map((r) => {
        const cur = this.store.fieldRecord(r.id);
        return cur ? { ...r, summary: cur.summary } : r;
      });
      this.store.updateEventPayload(taskId, seq, { ...p, recordIds, ...(records ? { records } : {}), ...(allRevoked ? { revokedAt: now } : {}) });
    } else if (p.type === 'field_record_batch') {
      const refreshed = dedupeRecords(p.records).map((r) => this.store.fieldRecord(r.id) ?? r);
      const hasDrafts = refreshed.some((r) => r.status === 'draft');
      this.store.updateEventPayload(taskId, seq, {
        ...p,
        records: refreshed,
        ...(p.status === 'pending' && !hasDrafts ? { status: 'resolved', decidedAt: now } : {}),
      } satisfies FieldRecordBatchGatePayload);
    }
  }

  /** Drop revoked evidence from claims: empty claims are archived, stable claims below the task threshold fall back to observation. */
  private cascadeEvidence(profileKey: string, now: number): void {
    const before = this.store.claimsOf(profileKey);
    let changed = false;
    const after = before.map((c) => {
      if (c.status === 'archived') return c;
      const ev = evidenceStats(this.store, profileKey, c.evidenceRecordIds);
      const live = c.evidenceRecordIds.filter((id) => this.store.fieldRecord(id)?.status !== 'revoked');
      if (live.length === c.evidenceRecordIds.length) return c;
      changed = true;
      const status = live.length === 0 ? 'archived' : c.status === 'stable' && ev.distinctTasks < PROFILE_LIMITS.STABLE_MIN_DISTINCT_TASKS ? 'observation' : c.status;
      return { ...c, evidenceRecordIds: live, status, lastEvidenceAt: ev.lastAt, updatedAt: now } satisfies StoredClaim;
    });
    if (!changed) return;
    this.store.replaceClaims(profileKey, after);
    this.store.insertRevision({ profileKey, actor: 'kernel', note: '撤销实测记录后级联更新证据', taskId: null, proposalSeq: null, snapshot: after, createdAt: now });
  }

  private afterRecordsChanged(profileKeys: Array<string | null | undefined>): void {
    this.deps.roster.flushMirror();
    this.deps.emit('talent/updated', { reason: 'records', profileKeys: [...new Set(profileKeys.filter((k): k is string => Boolean(k)))] });
  }

  // ---------------------------------------------------------------- L3 proposals

  private profileKeyFromArgs(args: Record<string, unknown>): string {
    if (typeof args.profileKey === 'string' && args.profileKey.trim()) {
      const parsed = parseProfileKey(args.profileKey);
      if (!parsed) throw new KernelError('bad_request', 'profileKey 格式应为 backend::modelId（backend 须为 claude-code / codex / antigravity）');
      return profileKeyOf(parsed.backend, parsed.canonicalModelId);
    }
    const backend = String(args.backend ?? '') as BackendKind;
    const modelId = String(args.modelId ?? '').trim();
    if (!['claude-code', 'codex', 'antigravity'].includes(backend) || !modelId) throw new KernelError('bad_request', '请提供 profileKey（backend::modelId）或 backend + modelId');
    return profileKeyOf(backend, modelId);
  }

  private validateEvidence(task: Task, profileKey: string, ids: unknown, strict: boolean, required: boolean): FieldRecordId[] {
    const list = Array.isArray(ids) ? [...new Set(ids.map(String))] as FieldRecordId[] : [];
    if (required && list.length === 0) throw new KernelError('bad_request', 'L3 条款必须绑定 evidenceRecordIds（同一模型的已确认实测记录）');
    for (const id of list) {
      const r = this.store.fieldRecord(id);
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
    const claims = new Map(this.store.claimsOf(profileKey).map((c) => [c.id, { ...c }]));
    const diff: ProfileUpdateDiffLine[] = [];
    const evidence = new Set<FieldRecordId>();
    const distinct = (ids: FieldRecordId[]) => {
      const recs = ids.map((id) => this.store.fieldRecord(id)).filter((r): r is FieldRecord => Boolean(r) && (strict ? r!.status === 'confirmed' : r!.status === 'confirmed' || r!.status === 'draft'));
      return { tasks: new Set(recs.map((r) => r.taskId ?? r.id)).size, last: recs.length ? Math.max(...recs.map((r) => r.decidedAt ?? r.createdAt)) : null };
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
    const view = (c: StoredClaim | null) => (c ? claimView(this.store, c, now).status : null);
    for (const op of ops) {
      switch (op.op) {
        case 'add': {
          if (!PROFILE_CLAIM_KINDS.includes(op.kind)) throw new KernelError('bad_request', `无效的条款类型：${String(op.kind)}`);
          if (op.kind === 'observations' && op.promote) throw new KernelError('bad_request', 'observations 条款不可直接晋升为 stable，请使用 strengths / weaknesses / cautions');
          const text = checkProfileText(op.text, PROFILE_LIMITS.CLAIM_MAX_LEN, '画像条款', { projectDirs: [task.projectDir] });
          const ids = this.validateEvidence(task, profileKey, op.evidenceRecordIds, strict, true);
          if (op.promote) requireStable(ids);
          const d = distinct(ids);
          const c: StoredClaim = { id: newId('clm'), profileKey, kind: op.kind, text, status: op.promote ? 'stable' : 'observation', evidenceRecordIds: ids, lastEvidenceAt: d.last, createdAt: now, updatedAt: now };
          claims.set(c.id, c);
          ids.forEach((i) => evidence.add(i));
          diff.push({ op: 'add', kind: op.kind, before: null, after: text, statusBefore: null, statusAfter: c.status });
          break;
        }
        case 'update': {
          const c = getClaim(op.claimId);
          const before = { ...c };
          if (op.text !== undefined) c.text = checkProfileText(op.text, PROFILE_LIMITS.CLAIM_MAX_LEN, '画像条款', { projectDirs: [task.projectDir] });
          if (op.evidenceRecordIds !== undefined) {
            const ids = this.validateEvidence(task, profileKey, op.evidenceRecordIds, strict, false);
            c.evidenceRecordIds = [...new Set([...c.evidenceRecordIds, ...ids])];
            ids.forEach((i) => evidence.add(i));
          }
          c.lastEvidenceAt = distinct(c.evidenceRecordIds).last ?? c.lastEvidenceAt;
          c.updatedAt = now;
          diff.push({ op: 'update', kind: c.kind, before: before.text, after: c.text, statusBefore: view(before), statusAfter: c.status });
          break;
        }
        case 'promote': {
          const c = getClaim(op.claimId);
          const before = { ...c };
          if (op.evidenceRecordIds !== undefined) {
            const ids = this.validateEvidence(task, profileKey, op.evidenceRecordIds, strict, false);
            c.evidenceRecordIds = [...new Set([...c.evidenceRecordIds, ...ids])];
            ids.forEach((i) => evidence.add(i));
          }
          this.validateEvidence(task, profileKey, c.evidenceRecordIds, strict, true);
          requireStable(c.evidenceRecordIds);
          c.status = 'stable';
          c.lastEvidenceAt = distinct(c.evidenceRecordIds).last ?? c.lastEvidenceAt;
          c.updatedAt = now;
          diff.push({ op: 'promote', kind: c.kind, before: before.text, after: c.text, statusBefore: view(before), statusAfter: 'stable' });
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
    const task = this.assertLeadSeat(taskId, leadSeat);
    const profileKey = this.profileKeyFromArgs(args);
    const rationale = typeof args.rationale === 'string' ? args.rationale.trim() : '';
    if (rationale.length < 4) throw new KernelError('bad_request', '请写明提议理由（rationale）');
    checkProfileText(rationale, 200, '提议理由', { projectDirs: [task.projectDir] });
    const ops = this.parseOps(args.ops);
    const now = this.deps.now();
    const baseRev = this.store.latestRevision(profileKey);
    const fullAccess = isLeadFullAccess(this.store, taskId);
    // Evidence must already be confirmed and belong to the same profileKey before applying or proposing an L3 claim.
    const { claims, diff, evidence } = this.applyOps(task, profileKey, ops, true, now);
    this.deps.flushSegment(taskId, leadSeat.id);
    if (fullAccess) {
      let appliedRev = baseRev;
      let ev!: BoardEvent;
      this.store.tx(() => {
        this.store.replaceClaims(profileKey, claims);
        appliedRev = this.store.insertRevision({ profileKey, actor: 'lead', note: `自动更新（完全放行）：${rationale}`, taskId, proposalSeq: null, snapshot: claims, createdAt: now });
        this.deps.roster.markMirrorDirty();
        const payload: ProfileUpdateProposalPayload = {
          type: 'profile_update_proposal', status: 'approved', profileKey, baseRev, rationale, ops, diff, evidenceRecordIds: evidence, decidedAt: now, appliedRev,
        };
        ev = this.store.appendEvent({
          taskId, kind: 'gate', from: { kind: 'seat', seatId: leadSeat.id }, fromSnapshot: fromSnapshotOf(leadSeat),
          body: `已自动更新模型画像（${profileKey}，r${appliedRev}，${diff.length} 项）：${rationale}`, payload, createdAt: now,
        });
      });
      this.deps.emit('board/appended', { event: ev });
      this.deps.roster.flushMirror();
      this.deps.emit('talent/updated', { reason: 'claims', profileKeys: [profileKey] });
      return { gateSeq: ev.seq, status: 'auto_approved', profileKey, rev: appliedRev, diff };
    }
    const payload: ProfileUpdateProposalPayload = { type: 'profile_update_proposal', status: 'pending', profileKey, baseRev, rationale, ops, diff, evidenceRecordIds: evidence };
    const ev = this.store.appendEvent({
      taskId, kind: 'gate', from: { kind: 'seat', seatId: leadSeat.id }, fromSnapshot: fromSnapshotOf(leadSeat),
      body: `模型画像变更提议（${profileKey}，${diff.length} 项）：${rationale}`, payload, createdAt: now,
    });
    this.deps.emit('board/appended', { event: ev });
    return { gateSeq: ev.seq, status: 'pending_user_approval', profileKey, diff };
  }

  decideProfileProposal(params: { taskId: TaskId; gateSeq: BoardSeq; decision: 'approve' | 'reject' }): ProfileProposalDecisionResult {
    const { taskId, gateSeq, decision } = params;
    const task = this.store.getTask(taskId);
    if (!task) throw new KernelError('not_found', `task ${taskId} not found`);
    const gate = this.store.getEvent(taskId, gateSeq);
    const payload = gate?.payload as ProfileUpdateProposalPayload | null;
    if (gate?.kind !== 'gate' || payload?.type !== 'profile_update_proposal') throw new KernelError('not_found', `画像变更提议 #${gateSeq} 不存在`);
    if (payload.status !== 'pending') throw new KernelError('conflict', `画像变更提议 #${gateSeq} 已${payload.status === 'approved' ? '批准' : '拒绝'}`);
    if (decision !== 'approve' && decision !== 'reject') throw new KernelError('bad_request', `无效的 decision：${String(decision)}`);
    const now = this.deps.now();
    let rev: number | null = null;
    this.store.tx(() => {
      if (decision === 'approve') {
        const curRev = this.store.latestRevision(payload.profileKey);
        if (payload.baseRev !== undefined && curRev !== payload.baseRev) {
          throw new KernelError('conflict', `模型画像 ${payload.profileKey} 在提议后已更新至 r${curRev}（提议基线为 r${payload.baseRev}），旧差异已过时；请基于最新画像重新提议后再确认`);
        }
        const { claims } = this.applyOps(task, payload.profileKey, payload.ops, true, now);
        this.store.replaceClaims(payload.profileKey, claims);
        rev = this.store.insertRevision({ profileKey: payload.profileKey, actor: 'user', note: `批准提议 #${gateSeq}：${payload.rationale}`, taskId, proposalSeq: gateSeq, snapshot: claims, createdAt: now });
        this.deps.roster.markMirrorDirty();
      }
      this.store.updateEventPayload(taskId, gateSeq, { ...payload, status: decision === 'approve' ? 'approved' : 'rejected', decidedAt: now, ...(rev !== null ? { appliedRev: rev } : {}) } satisfies ProfileUpdateProposalPayload);
    });
    this.deps.emit('board/updated', { event: this.store.getEvent(taskId, gateSeq)! });
    if (rev !== null) {
      this.deps.roster.flushMirror();
      this.deps.emit('talent/updated', { reason: 'claims', profileKeys: [payload.profileKey] });
    }
    return { gateSeq, decision, profileKey: payload.profileKey, rev, claims: this.store.claimsOf(payload.profileKey).map((c) => claimView(this.store, c, now)) };
  }

  rollbackProfileRevision(params: { profileKey: string; rev: number }): ProfileRollbackResult {
    const parsed = parseProfileKey(String(params.profileKey ?? ''));
    if (!parsed) throw new KernelError('bad_request', 'profileKey 格式应为 backend::modelId');
    const profileKey = profileKeyOf(parsed.backend, parsed.canonicalModelId);
    const { rev } = params;
    const latest = this.store.latestRevision(profileKey);
    if (!Number.isSafeInteger(rev) || rev < 0 || rev > latest) throw new KernelError('bad_request', `版本 r${String(rev)} 不存在（当前最新 r${latest}）`);
    if (rev === latest) throw new KernelError('conflict', `r${rev} 已是当前版本`);
    const snapshot = rev === 0 ? [] : this.store.revision(profileKey, rev)?.snapshot;
    if (!snapshot) throw new KernelError('not_found', `版本 r${rev} 不存在`);
    const now = this.deps.now();
    // Reconcile restored claims against live confirmed evidence so rollback can never resurrect revoked records or bypass distinctTasks>=2.
    const reconciled: StoredClaim[] = snapshot.map((c) => {
      if (c.status === 'archived') return { ...c, updatedAt: now };
      const ev = evidenceStats(this.store, profileKey, c.evidenceRecordIds);
      const validIds = ev.valid.map((r) => r.id);
      if (validIds.length === 0) {
        return { ...c, evidenceRecordIds: [], status: 'archived', lastEvidenceAt: null, updatedAt: now };
      }
      const nextStatus = c.status === 'stable' && ev.distinctTasks < PROFILE_LIMITS.STABLE_MIN_DISTINCT_TASKS ? 'observation' : c.status;
      return { ...c, evidenceRecordIds: validIds, status: nextStatus, lastEvidenceAt: ev.lastAt, updatedAt: now };
    });
    const newRev = this.store.tx(() => {
      this.store.replaceClaims(profileKey, reconciled);
      const r = this.store.insertRevision({ profileKey, actor: 'user', note: `回滚到 r${rev}`, taskId: null, proposalSeq: null, snapshot: reconciled, createdAt: now });
      this.deps.roster.markMirrorDirty();
      return r;
    });
    this.deps.roster.flushMirror();
    this.deps.emit('talent/updated', { reason: 'claims', profileKeys: [profileKey] });
    return { profileKey, rev: newRev, restoredFromRev: rev, claims: this.store.claimsOf(profileKey).map((c) => claimView(this.store, c, now)) };
  }

  // ---------------------------------------------------------------- queries

  listProfiles(): TalentProfileListResult {
    const now = this.deps.now();
    const candidates = this.deps.roster.syncFromFile();
    const keys = new Set(knownProfileKeys(this.store));
    for (const c of candidates) if (c.strengths || c.weaknesses) keys.add(profileKeyOf(c.model.backend, c.model.modelId));
    const mirror = this.deps.roster.flushMirrorIfNeeded();
    return { profiles: [...keys].sort().map((k) => buildProfileSummary(this.store, k, now, candidates)), mirror };
  }

  getProfile(profileKey: string): ModelProfileDetail {
    const parsed = parseProfileKey(String(profileKey ?? ''));
    if (!parsed) throw new KernelError('bad_request', 'profileKey 格式应为 backend::modelId');
    const key = profileKeyOf(parsed.backend, parsed.canonicalModelId);
    const now = this.deps.now();
    this.deps.roster.flushMirrorIfNeeded();
    const summary = buildProfileSummary(this.store, key, now);
    return {
      ...summary,
      recentRecords: this.store.fieldRecordsFiltered({ status: 'confirmed', profileKey: key }).reverse().slice(0, 20),
      revisions: this.store.revisionsOf(key).map((r) => ({ rev: r.rev, actor: r.actor, note: r.note, taskId: r.taskId, proposalSeq: r.proposalSeq, claimCount: r.snapshot.filter((c) => c.status !== 'archived').length, createdAt: r.createdAt })),
    };
  }

  /** talent_profile_get: full slices, claims and the latest L1 evidence for one model, trimmed for the lead's context. */
  mcpProfileGet(args: Record<string, unknown>) {
    const detail = this.getProfile(this.profileKeyFromArgs(args));
    return {
      profileKey: detail.profileKey, confidence: detail.confidence, totals: detail.totals, slices: detail.slices,
      claims: detail.claims.filter((c) => c.status !== 'archived').map((c) => ({ id: c.id, kind: c.kind, text: c.text, status: c.status, distinctTasks: c.distinctTasks, scopeNote: c.scopeNote, evidenceRecordIds: c.evidenceRecordIds })),
      prior: detail.prior,
      recentRecords: detail.recentRecords.slice(0, 8).map((r) => ({
        id: r.id, taskLabel: r.taskLabel, effort: r.effort, roleCategory: r.roleCategory, summary: r.summary,
        attributionQuality: r.attributionQuality, confounders: r.confounders, metrics: r.metrics,
      })),
      latestRev: detail.latestRev,
    };
  }

  /** Attach a compact résumé line to every model in a check_resources result. */
  attachProfiles<T extends { backends: Array<{ backend: BackendKind; models: Array<{ modelId: string }> }> }>(result: T, include: boolean): T {
    if (!include) return result;
    const now = this.deps.now();
    const candidates = this.store.candidates();
    const cache = new Map<string, string>();
    const lineOf = (backend: BackendKind, modelId: string) => {
      const key = profileKeyOf(backend, modelId);
      if (!cache.has(key)) cache.set(key, compactProfileLine(buildProfileSummary(this.store, key, now, candidates)));
      return cache.get(key)!;
    };
    return {
      ...result,
      backends: result.backends.map((b) => ({ ...b, models: b.models.map((m) => ({ ...m, profile: lineOf(b.backend, m.modelId) })) })),
    };
  }

  // ---------------------------------------------------------------- mirror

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
        if (!diff.ok) {
          skipped.push(diff.reason);
        } else {
          // Step 2: 3-way check (baseline vs disk vs current DB) so untouched disk rows never clobber newer DB edits,
          // and two-sided divergent edits on the same record are rejected with zero DB writes.
          for (const edit of diff.changed) {
            const r = this.store.fieldRecord(edit.id);
            if (!r || r.status !== 'confirmed') {
              skipped.push(`${edit.id}: 该记录在数据库中已不存在或非确认状态，无法导入`);
              continue;
            }
            const task = r.taskId ? this.store.getTask(r.taskId) : null;
            let validated: string;
            try {
              validated = checkProfileText(edit.diskSummary, PROFILE_LIMITS.SUMMARY_MAX_LEN, '实测摘要', { projectDirs: [task?.projectDir] });
            } catch (err) {
              skipped.push(`${edit.id}: ${err instanceof Error ? err.message : String(err)}`);
              continue;
            }
            const dbNorm = normalizeRecordSummaryForMirror(r.summary);
            const diskNorm = normalizeRecordSummaryForMirror(validated);
            if (dbNorm === diskNorm) continue; // already converged
            if (dbNorm !== edit.baseSummary) {
              skipped.push(`${edit.id}: 应用内与 roster.md 对同一记录进行了不同修改（双向分歧），已拒绝导入并保留冲突`);
              continue;
            }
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
          for (const item of toApply) this.store.updateFieldRecord(item.id, { summary: item.summary });
          imported = toApply.length;
        });
      }
    }
    const mirror = this.deps.roster.flushMirror({ force: true });
    this.deps.emit('talent/updated', { reason: 'mirror', profileKeys: [] });
    return { mirror, imported, skipped };
  }
}

function dedupeRecords(records: FieldRecord[]): FieldRecord[] {
  const byId = new Map<FieldRecordId, FieldRecord>();
  for (const r of records) byId.set(r.id, r);
  return [...byId.values()];
}
