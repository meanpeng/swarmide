import { resolveRepoKey } from '../../experience/repo-key';
import type { BackendModelList, BoardRecord, BoardSeq, Seat, SeatId, StaffingRow, Task, TaskId } from '@swarmide/shared';
import { KernelError } from '../../errors';
import { defaultEffortFor } from '../../util/model-cost';
import { emitSeat, fromSnapshotOf, notifyLeadSystem, type OrchestratorContext, requireSeat, requireTask } from '../context';
import { formatHiringModelDisabledError, isHiringModelDisabled, readStoredHiringModelSettings } from '../sessions/hiring-models';
import {
  assertValidAutoApproveCommands,
  makeSeat,
  normalizeStaffingRow,
  resolveCheckTargets,
  rosterKey,
  type RosterServiceDeps,
  type RosterState,
} from './roster-shared';
import type { WorkspaceRosterSyncPort } from './workspace-roster-sync';

export class StaffingService {
  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: RosterServiceDeps,
    private readonly state: RosterState,
    private readonly workspaceSync: WorkspaceRosterSyncPort,
  ) {}

  proposeStaffing(
    taskId: TaskId,
    callerSeatId: SeatId,
    rationale: string | undefined,
    rows: StaffingRow[],
    availableModels?: readonly BackendModelList[],
    leadOwned = false,
  ): { proposalSeq: BoardSeq; proposedSeats: Seat[]; autoApply: boolean } {
    const { store } = this.ctx;
    const task = requireTask(store, taskId);
    if (task.status !== 'active' && task.status !== 'paused') throw new KernelError('conflict', '任务已结束，不能招聘');
    const caller = store.tasks.getSeat(taskId, callerSeatId);
    if (!caller || caller.id !== task.leadSeatId || caller.lifecycle !== 'active' || caller.role !== 'lead')
      throw new KernelError('bad_request', 'only the lead seat may propose staffing');
    if (!Array.isArray(rows) || rows.length === 0) throw new KernelError('bad_request', 'staffing proposal must include at least one row');

    const normalized = rows.map((row) => {
      const r = normalizeStaffingRow(row);
      if (r.model.effort === null && availableModels) {
        const listed = availableModels.find((l) => l.backend === r.model.backend)?.models.find((m) => m.modelId === r.model.modelId);
        const def = listed ? defaultEffortFor(listed.efforts) : null;
        if (def) return { ...r, model: { ...r.model, effort: def } };
      }
      return r;
    });
    const hiring = readStoredHiringModelSettings(store);
    const onRoster = new Set(task.projectDir ? store.tasks.workspaceMembers(task.projectDir).map((m) => m.handle) : []);
    const seen = new Set<string>();
    for (const r of normalized) {
      if (!r.handle) throw new KernelError('bad_request', 'seat handle must not be empty');
      assertValidAutoApproveCommands(r.charter.autoApproveCommands, `成员 @${r.handle} 的 autoApproveCommands`);
      if (seen.has(r.handle)) throw new KernelError('bad_request', `duplicate handle in proposal: ${r.handle}`);
      seen.add(r.handle);
      const taken = store.tasks.seatByHandle(taskId, r.handle);
      if (taken) {
        const next =
          taken.lifecycle === 'active'
            ? `@${r.handle} 已在岗，直接用 assign 派活即可，不需要再招`
            : taken.lifecycle === 'provisioning'
              ? `@${r.handle} 正在初始化，等它就绪后直接派活，不需要再招`
              : taken.lifecycle === 'failed_provisioning'
                ? `@${r.handle} 初始化失败，请先处理它（见看板上的失败说明）或换一个名称`
                : `@${r.handle} 已离岗，名称不能复用，请换一个名称`;
        throw new KernelError('conflict', `handle '${r.handle}' is already in use in this task：${next}`);
      }
      if (r.ephemeral && task.projectDir) {
        if (onRoster.has(r.handle))
          throw new KernelError('conflict', `临时成员名称 @${r.handle} 与工作区花名册已有成员重名，请改用其他名称`);
        if (this.state.isHandleClaimed(task.projectDir, r.handle))
          throw new KernelError('conflict', `工作区正在审批同名成员 @${r.handle}，临时成员请改用其他名称`);
      }
      if (isHiringModelDisabled(hiring, r.model.backend, r.model.modelId)) {
        throw new KernelError('bad_request', formatHiringModelDisabledError(r.model.backend, r.model.modelId, availableModels, hiring));
      }
    }

    const now = this.ctx.now();
    const quotaBlocks =
      leadOwned &&
      normalized.some(({ model }) => {
        const pools = store.runtime.latestQuotas().filter((snapshot) => snapshot.backend === model.backend);
        return (
          pools.length > 0 &&
          pools.every((pool) =>
            pool.windows.some((window) => window.status === 'exhausted' && (window.resetsAt === null || window.resetsAt > now)),
          )
        );
      });
    const autoApply = leadOwned && !quotaBlocks;
    this.deps.turns.flushSegment(taskId, callerSeatId);
    let gateEvent!: BoardRecord;
    const proposedSeats: Seat[] = [];
    store.tx(() => {
      gateEvent = store.gates.appendGate({
        taskId,
        from: { kind: 'seat', seatId: callerSeatId },
        fromSnapshot: fromSnapshotOf(caller),
        body:
          rationale?.trim() ||
          `提议雇佣 ${normalized.length} 名成员：${normalized.map((r) => `${r.handle}${r.ephemeral ? '（临时）' : ''}`).join('、')}`,
        payload: {
          type: 'staffing_proposal',
          status: 'pending',
          ...(autoApply ? { decisionOwner: 'lead' } : {}),
          rationale: rationale?.trim() || undefined,
          rows: normalized,
        },
        createdAt: now,
      });
      for (const r of normalized) {
        const seat = makeSeat({
          taskId,
          handle: r.handle,
          role: 'member',
          roleCategory: r.roleCategory,
          charter: r.charter,
          model: r.model,
          permission: r.access === 'read' ? 'read_only' : 'auto_edit',
          access: r.access,
          ephemeral: Boolean(r.ephemeral),
          lifecycle: 'proposed',
          createdAt: now,
        });
        store.tasks.insertSeat(seat, { proposalSeq: gateEvent.seq });
        proposedSeats.push(seat);
      }
    });
    this.ctx.emit('board/appended', { event: gateEvent });
    for (const s of proposedSeats) this.ctx.emit('seat/updated', { seat: s });
    return { proposalSeq: gateEvent.seq, proposedSeats, autoApply };
  }

  async decideStaffing(
    params: { taskId: TaskId; proposalSeq: BoardSeq; decision: 'approve' | 'reject'; rows?: StaffingRow[] },
    actor: 'user' | 'lead' = 'user',
  ): Promise<{ seats: Seat[] }> {
    const { store } = this.ctx;
    const projectDir = requireTask(store, params.taskId).projectDir;
    const repoKey = params.decision === 'approve' && projectDir ? await resolveRepoKey(projectDir) : null;
    const task = requireTask(store, params.taskId);
    if (task.status !== 'active' && task.status !== 'paused') throw new KernelError('conflict', '任务已结束，不能处理招聘提议');
    const prop = store.gates.staffingProposal(params.taskId, params.proposalSeq);
    if (!prop) throw new KernelError('not_found', `staffing proposal #${params.proposalSeq} not found`);
    if (prop.status !== 'pending') throw new KernelError('conflict', `staffing proposal #${params.proposalSeq} already ${prop.status}`);

    const gateEv = store.gates.getGateEvent(params.taskId, params.proposalSeq);
    const leadOwned = (gateEv?.payload as { decisionOwner?: string } | null)?.decisionOwner === 'lead';
    if (leadOwned !== (actor === 'lead')) throw new KernelError('conflict', '此招聘提议由另一方处理');
    const origRows =
      gateEv?.payload && typeof gateEv.payload === 'object' && Array.isArray((gateEv.payload as { rows?: unknown }).rows)
        ? (gateEv.payload as { rows: StaffingRow[] }).rows
        : [];
    const effectiveRows = (params.rows?.length ? params.rows : origRows).map(normalizeStaffingRow);
    const now = this.ctx.now();
    const actorLabel = actor === 'lead' ? '主控' : '用户';
    const proposalSeats = store.tasks
      .listSeats(params.taskId)
      .filter((s) => store.tasks.seatExt(params.taskId, s.id).proposalSeq === params.proposalSeq && s.lifecycle === 'proposed');

    if (params.decision === 'reject') {
      let noticeEv!: BoardRecord;
      store.tx(() => {
        for (const s of proposalSeats)
          store.tasks.updateSeat(params.taskId, s.id, {
            lifecycle: 'dismissed',
            dismissedAt: now,
            statusReason: `${actorLabel}拒绝了该招聘提议`,
          });
        noticeEv = store.board.appendEvent({
          taskId: params.taskId,
          kind: 'system',
          from: { kind: 'kernel' },
          body: `${actorLabel}拒绝了招聘计划 #${params.proposalSeq}。`,
          refs: [params.proposalSeq],
          payload: { type: 'staffing_decision', proposalSeq: params.proposalSeq, decision: 'reject' },
          createdAt: now,
        });
        if (gateEv?.payload && typeof gateEv.payload === 'object') {
          store.gates.updatePayload(params.taskId, params.proposalSeq, 'pending', {
            ...(gateEv.payload as Record<string, unknown>),
            status: 'rejected',
            decidedAt: now,
            receiptSeq: noticeEv.seq,
          });
        }
        if (actor !== 'lead') store.board.insertDelivery(params.taskId, noticeEv.seq, task.leadSeatId, 'lead');
      });
      for (const s of proposalSeats) emitSeat(this.ctx, params.taskId, s.id);
      if (gateEv) this.ctx.emit('board/updated', { event: store.gates.getGateEvent(params.taskId, params.proposalSeq)! });
      this.ctx.emit('board/appended', { event: store.board.getEvent(params.taskId, noticeEv.seq)! });
      this.workspaceSync.fillFromRoster(params.taskId);
      if (actor !== 'lead') this.ctx.drainQueue();
      return { seats: [] };
    }

    for (const r of effectiveRows) {
      assertValidAutoApproveCommands(r.charter.autoApproveCommands, `成员 @${r.handle} 的 autoApproveCommands`);
    }

    const claims: string[] = [];
    if (task.projectDir) {
      const onRoster = new Set(store.tasks.workspaceMembers(task.projectDir).map((m) => m.handle));
      for (const r of effectiveRows) {
        const key = rosterKey(task.projectDir, r.handle);
        if (onRoster.has(r.handle))
          throw new KernelError('conflict', `工作区已有成员 @${r.handle}（已在其他会话招聘），请拒绝该提议或改用其他名称`);
        if (this.state.hiringClaims.has(key))
          throw new KernelError('conflict', `工作区正在另一个会话批准 @${r.handle}，同名成员只能有一个，请拒绝该提议或改用其他名称`);
        claims.push(key);
      }
    }
    for (const k of claims) this.state.hiringClaims.add(k);
    try {
      return await this.approveStaffing(task, params.proposalSeq, gateEv, effectiveRows, proposalSeats, now, actor, repoKey);
    } finally {
      for (const k of claims) this.state.hiringClaims.delete(k);
    }
  }

  private async approveStaffing(
    task: Task,
    proposalSeq: BoardSeq,
    gateEv: BoardRecord | null,
    effectiveRows: StaffingRow[],
    proposalSeats: Seat[],
    now: number,
    actor: 'user' | 'lead',
    repoKey: string | null,
  ): Promise<{ seats: Seat[] }> {
    const actorLabel = actor === 'lead' ? '主控' : '用户';
    const { store } = this.ctx;
    const approvedSeats: Seat[] = [];
    store.tx(() => {
      if (gateEv?.payload && typeof gateEv.payload === 'object') {
        store.gates.updatePayload(task.id, proposalSeq, 'pending', {
          ...(gateEv.payload as Record<string, unknown>),
          status: 'approved',
          rows: effectiveRows,
          decidedAt: now,
        });
      }
      const byHandle = new Map(proposalSeats.map((s) => [s.handle, s]));
      const keptIds = new Set<SeatId>();
      for (const r of effectiveRows) {
        const existing = byHandle.get(r.handle);
        if (existing) {
          keptIds.add(existing.id);
          store.tasks.updateSeat(task.id, existing.id, {
            roleCategory: r.roleCategory,
            charter: r.charter,
            model: r.model,
            permission: r.access === 'read' ? 'read_only' : 'auto_edit',
            access: r.access,
            ephemeral: Boolean(r.ephemeral),
            lifecycle: 'approved',
            statusReason: null,
          });
          approvedSeats.push(store.tasks.getSeat(task.id, existing.id)!);
        } else {
          if (store.tasks.seatByHandle(task.id, r.handle))
            throw new KernelError('conflict', `handle '${r.handle}' is already active in this task`);
          const seat = makeSeat({
            taskId: task.id,
            handle: r.handle,
            role: 'member',
            roleCategory: r.roleCategory,
            charter: r.charter,
            model: r.model,
            permission: r.access === 'read' ? 'read_only' : 'auto_edit',
            access: r.access,
            ephemeral: Boolean(r.ephemeral),
            lifecycle: 'approved',
            createdAt: now,
          });
          store.tasks.insertSeat(seat, { proposalSeq });
          approvedSeats.push(seat);
        }
      }
      for (const s of proposalSeats)
        if (!keptIds.has(s.id)) store.tasks.updateSeat(task.id, s.id, { lifecycle: 'dismissed', dismissedAt: now });
      const handleToId = new Map(
        store.tasks
          .listSeats(task.id)
          .filter((s) => s.lifecycle !== 'dismissed')
          .map((s) => [s.handle, s.id]),
      );
      for (const r of effectiveRows) {
        const cid = handleToId.get(r.handle);
        const targets = cid ? resolveCheckTargets(r.checks, handleToId, cid) : [];
        if (cid && targets.length) store.tasks.setChecks(task.id, cid, targets);
      }
    });

    if (gateEv) this.ctx.emit('board/updated', { event: store.gates.getGateEvent(task.id, proposalSeq)! });
    for (const s of approvedSeats) await this.provisionSeat(task.id, s.id);
    const readSeats = () => approvedSeats.map((seat) => store.tasks.getSeat(task.id, seat.id)!);
    if (store.tasks.getTask(task.id)?.status === 'archived') return { seats: readSeats() };
    const registered: Seat[] = [];
    if (task.projectDir) {
      store.tx(() => {
        for (const approved of approvedSeats) {
          const seat = store.tasks.getSeat(task.id, approved.id);
          if (
            !seat ||
            seat.ephemeral ||
            seat.handle !== approved.handle ||
            (seat.lifecycle !== 'active' && seat.lifecycle !== 'failed_provisioning')
          )
            continue;
          this.workspaceSync.registerHiredMember(task, seat, repoKey, this.ctx.now());
          registered.push(store.tasks.getSeat(task.id, seat.id)!);
        }
      });
    }
    const finalSeats = readSeats();
    this.workspaceSync.publishHiredMembers(task, registered);
    for (const seat of registered) this.ctx.emit('seat/updated', { seat });
    this.workspaceSync.fillFromRoster(task.id);
    if (store.tasks.getTask(task.id)?.status === 'archived') return { seats: readSeats() };

    const active = finalSeats.filter((s) => s.lifecycle === 'active').map((s) => `@${s.handle}`);
    const failed = finalSeats.filter((s) => s.lifecycle === 'failed_provisioning').map((s) => `@${s.handle}`);
    const body = `${actorLabel}已批准招聘计划 #${proposalSeq}。${active.length ? `已激活 ${active.join('、')}。` : ''}${failed.length ? `成员初始化失败：${failed.join('、')}。` : ''}`;
    store.tx(() => {
      const receipt = notifyLeadSystem(this.ctx, task.id, actor === 'lead' ? null : task.leadSeatId, body, {
        refs: [proposalSeq],
        payload: { type: 'staffing_decision', proposalSeq, decision: 'approve', seatIds: finalSeats.map((s) => s.id) },
        drain: actor !== 'lead',
      });
      const proposal = store.gates.getGateEvent(task.id, proposalSeq);
      if (proposal?.payload && typeof proposal.payload === 'object') {
        store.gates.updatePayload(task.id, proposalSeq, 'approved', { ...proposal.payload, receiptSeq: receipt.seq });
        this.ctx.emit('board/updated', { event: store.gates.getGateEvent(task.id, proposalSeq)! });
      }
    });
    return { seats: finalSeats };
  }

  private async provisionSeat(taskId: TaskId, seatId: SeatId): Promise<Seat> {
    const { store } = this.ctx;
    const current = () => requireSeat(store, taskId, seatId);
    const seat = current();
    if (seat.lifecycle !== 'approved') return seat;
    const archived = () => store.tasks.getTask(taskId)?.status === 'archived';
    const keepInactive = () => {
      if (current().lifecycle === 'dismissed') return current();
      store.tasks.updateSeat(taskId, seatId, { lifecycle: 'approved', statusReason: '任务已归档，成员未激活' });
      const s = current();
      this.ctx.emit('seat/updated', { seat: s });
      return s;
    };
    if (archived()) return keepInactive();
    store.tasks.updateSeat(taskId, seatId, { lifecycle: 'provisioning', statusReason: null });
    this.ctx.emit('seat/updated', { seat: current() });

    try {
      if (seat.access === 'write') {
        const prevInt = store.runtime.worktree(taskId, null);
        const seatWt = await this.deps.wtFlow.track(taskId, () => this.ctx.worktrees.createSeatWorktree(taskId, seat));
        if (current().lifecycle !== 'provisioning') return this.abandonProvisioning(taskId, seatId);
        if (archived()) return keepInactive();
        const curInt = store.runtime.worktree(taskId, null);
        if (!prevInt && curInt) {
          this.ctx.emit('worktree/updated', { worktree: curInt });
          this.ctx.emit('task/updated', { task: store.tasks.getTask(taskId)! });
        }
        if (seatWt) this.ctx.emit('worktree/updated', { worktree: seatWt });
      }
      store.tasks.updateSeat(taskId, seatId, { lifecycle: 'active', statusReason: null });
      const active = current();
      this.ctx.emit('seat/updated', { seat: active });
      // In the background: hiring returns at once, and the member's first turn waits for the result.
      this.deps.wtFlow.environments.begin(active);
      return active;
    } catch (err) {
      if (current().lifecycle !== 'provisioning') return this.abandonProvisioning(taskId, seatId);
      if (archived()) return keepInactive();
      const reason = err instanceof Error ? err.message : String(err);
      store.tasks.updateSeat(taskId, seatId, { lifecycle: 'failed_provisioning', statusReason: reason });
      const failed = current();
      this.ctx.emit('seat/updated', { seat: failed });
      this.ctx.emit('kernel/notice', { level: 'error', message: `成员 @${seat.handle} 初始化失败：${reason}`, taskId });
      return failed;
    }
  }

  private async abandonProvisioning(taskId: TaskId, seatId: SeatId): Promise<Seat> {
    await this.deps.wtFlow.environments.stop(taskId, seatId);
    await this.ctx.worktrees.removeSeatWorktree(taskId, seatId, { discardUnmergedWork: false }).catch(() => false);
    const wt = this.ctx.store.runtime.worktrees(taskId).find((w) => w.seatId === seatId) ?? null;
    if (wt) this.ctx.emit('worktree/updated', { worktree: wt });
    return this.ctx.store.tasks.getSeat(taskId, seatId)!;
  }
}
