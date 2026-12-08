import type { StoredRosterChangeGate, RosterChangeSeatFingerprint } from '../../util/roster-gate';
import type {
  BackendModelList, BoardRecord, BoardSeq, RosterChangeAppliedItem, RosterChangeDecisionResult,
  RosterChangePlanItem, Seat, SeatId, TaskId,
} from '@swarmide/shared';
import type { WorkspaceMember } from '../../db/store';
import { KernelError } from '../../errors';
import { fromSnapshotOf, requireTask, supersededGatePayload, type OrchestratorContext } from '../context';
import { formatHiringModelDisabledError, isHiringModelDisabled, readStoredHiringModelSettings } from '../sessions/hiring-models';
import {
  applyCharterPatch, computeSeatFingerprint, describePatchChanges, parseReviseRosterArgs, snapshotSeatForPlan,
} from './roster-change';
import {
  executeRosterChangePlan, type RosterChangeOpsPort, type RosterChangePlan,
} from './roster-change-executor';
import type { RosterServiceDeps, RosterState } from './roster-shared';
import type { WorkspaceRosterSyncPort } from './workspace-roster-sync';

export class RosterChangeService {
  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: RosterServiceDeps,
    private readonly state: RosterState,
    private readonly workspaceSync: WorkspaceRosterSyncPort,
    private readonly seatOps: RosterChangeOpsPort,
  ) {}

  private async buildRosterChangePlan(
    taskId: TaskId,
    callerSeatId: SeatId,
    args: Record<string, unknown>,
    availableModels?: readonly BackendModelList[],
  ): Promise<RosterChangePlan> {
    const { store } = this.ctx;
    const task = requireTask(store, taskId);
    if (task.status === 'archived' || task.status === 'completed') {
      throw new KernelError('conflict', `任务已${task.status === 'archived' ? '归档' : '完成'}，无法发起成员变更`);
    }
    const caller = store.tasks.getSeat(taskId, callerSeatId);
    if (!caller || caller.role !== 'lead') throw new KernelError('bad_request', 'only the lead seat may revise roster');

    const parsed = parseReviseRosterArgs(args);
    const hiring = readStoredHiringModelSettings(store);
    const activeSeats = store.tasks.listSeats(taskId).filter((s) => s.lifecycle === 'active');
    const handleById = new Map(activeSeats.map((s) => [s.id, s.handle]));
    const activeByHandle = new Map(activeSeats.map((s) => [s.handle, s]));
    const rosterByHandle = new Map<string, WorkspaceMember>(
      task.projectDir ? store.tasks.workspaceMembers(task.projectDir).map((m) => [m.handle, m]) : [],
    );

    const seenSeatIds = new Set<SeatId>();
    const resolvedEntries = parsed.changes.map((entry) => {
      const seat = this.ctx.resolveTargetSeat(taskId, entry.seatRef);
      if (seat.role === 'lead') throw new KernelError('bad_request', '不能通过 revise_roster 修改或解雇主控');
      if (seenSeatIds.has(seat.id)) throw new KernelError('bad_request', `同一批次中不能重复修改同一成员 @${seat.handle}`);
      seenSeatIds.add(seat.id);
      return { entry, seat };
    });

    const promotedIds = new Set<SeatId>(
      resolvedEntries.filter(({ entry, seat }) => entry.patch?.ephemeral === false && Boolean(seat.ephemeral)).map(({ seat }) => seat.id),
    );
    const dismissedIds = new Set<SeatId>(
      resolvedEntries.filter(({ entry }) => Boolean(entry.dismiss)).map(({ seat }) => seat.id),
    );

    const items: RosterChangePlanItem[] = [];
    const fpBySeatId = new Map<SeatId, RosterChangeSeatFingerprint>();
    const lockHandles = new Set<string>();

    const recordFp = (s: Seat) => {
      if (!fpBySeatId.has(s.id)) fpBySeatId.set(s.id, computeSeatFingerprint(store, s));
      lockHandles.add(s.handle);
    };

    for (const { entry, seat } of resolvedEntries) {
      recordFp(seat);
      const before = snapshotSeatForPlan(seat, handleById);

      if (entry.patch) {
        const patch = entry.patch;
        if (patch.permission !== undefined && seat.access === 'read' && patch.permission !== 'read_only') {
          throw new KernelError('bad_request', `只读成员 @${seat.handle} 的权限必须保持 read_only`);
        }
        if (patch.ephemeral === false) {
          if (!seat.ephemeral) throw new KernelError('bad_request', `成员 @${seat.handle} 已经是常驻成员，无需转正`);
          if (!task.projectDir) throw new KernelError('bad_request', '纯单聊任务未绑定工作区目录，临时成员无法转正入册');
          if (rosterByHandle.has(seat.handle)) throw new KernelError('conflict', `工作区花名册已存在同名成员 @${seat.handle}，无法转正`);
          if (this.state.isHandleClaimed(task.projectDir, seat.handle)) throw new KernelError('conflict', `工作区正在审批同名成员 @${seat.handle}，无法转正`);
          if (store.tasks.workspaceHandleInUse(task.projectDir, seat.handle, seat.id)) {
            throw new KernelError('conflict', `工作区其他会话已存在同名常驻成员 @${seat.handle}，无法转正`);
          }
        }
        if (patch.model && isHiringModelDisabled(hiring, patch.model.backend, patch.model.modelId)) {
          throw new KernelError('bad_request', formatHiringModelDisabledError(patch.model.backend, patch.model.modelId, availableModels, hiring));
        }
        let nextChecksHandles = before.checks;
        let nextCheckSeatIds: SeatId[] | undefined;
        if (patch.checks !== undefined) {
          const deduped: string[] = [];
          const dedupedIds: SeatId[] = [];
          for (const rawH of patch.checks) {
            const clean = rawH.replace(/^@/, '').trim();
            const target = this.ctx.resolveTargetSeat(taskId, clean);
            if (target.id === seat.id) continue;
            if (!dedupedIds.includes(target.id)) {
              dedupedIds.push(target.id);
              deduped.push(target.handle);
              recordFp(target);
            }
          }
          nextChecksHandles = deduped;
          nextCheckSeatIds = dedupedIds;
        }
        const nextCharter = applyCharterPatch(seat.charter, patch.charter);
        const nextPermission = patch.permission !== undefined ? patch.permission : seat.permission;
        const nextModel = patch.model ?? seat.model;
        const nextEphemeral = patch.ephemeral === false ? false : Boolean(seat.ephemeral);
        const after = {
          ephemeral: nextEphemeral,
          permission: nextPermission,
          model: { backend: nextModel.backend, modelId: nextModel.modelId, effort: nextModel.effort ?? null },
          responsibility: nextCharter.responsibility,
          ownedPaths: [...nextCharter.ownedPaths],
          forbidden: [...nextCharter.forbidden],
          checks: nextChecksHandles,
        };

        const affectedTasks = this.workspaceSync.computeAffectedTasksForPlan(task, seat, patch.ephemeral === false);
        const workspaceBefore = !seat.ephemeral && patch.ephemeral !== false && task.projectDir
          ? store.tasks.workspaceMember(seat.memberId)
          : null;

        items.push({
          kind: 'patch',
          seatId: seat.id,
          handle: seat.handle,
          ephemeral: Boolean(seat.ephemeral),
          scope: (seat.memberId || patch.ephemeral === false) && task.projectDir ? 'workspace' : 'task',
          patch: { ...patch, ...(patch.checks !== undefined ? { checks: nextChecksHandles, checkSeatIds: nextCheckSeatIds } : {}) },
          changesSummary: describePatchChanges(seat, patch, before, after, workspaceBefore),
          affectedTasks,
          before,
          after,
        });
      } else if (entry.dismiss) {
        const busy = this.seatOps.outstandingWorkReason(taskId, seat.id);
        if (busy) throw new KernelError('conflict', `成员 @${seat.handle} ${busy}，请先结案或等待空闲后再${entry.dismiss.mergeIntoRef ? '合并' : '解雇'}`);

        let mergeTarget: Seat | null = null;
        if (entry.dismiss.mergeIntoRef) {
          mergeTarget = this.ctx.resolveTargetSeat(taskId, entry.dismiss.mergeIntoRef);
          if (mergeTarget.role === 'lead') throw new KernelError('bad_request', '不能将成员合并到主控');
          if (mergeTarget.id === seat.id) throw new KernelError('bad_request', '不能将成员合并到自身');
          if (dismissedIds.has(mergeTarget.id)) throw new KernelError('bad_request', `合并目标 @${mergeTarget.handle} 不能在同一批次中被解雇`);
          if (!seat.ephemeral && mergeTarget.ephemeral && !promotedIds.has(mergeTarget.id)) {
            throw new KernelError('bad_request', `常驻成员 @${seat.handle} 的合并目标 @${mergeTarget.handle} 必须是常驻成员（或在本批次同步转正）`);
          }
          const tgtBusy = this.seatOps.outstandingWorkReason(taskId, mergeTarget.id);
          if (tgtBusy) throw new KernelError('conflict', `合并目标 @${mergeTarget.handle} ${tgtBusy}，请先结案或等待空闲后再合并`);
          if (task.projectDir && !mergeTarget.ephemeral) {
            for (const copy of store.tasks.activeSeatsForMember(mergeTarget.memberId).filter((copy) => copy.taskId !== taskId)) {
              const tcb = this.seatOps.outstandingWorkReason(copy.taskId, copy.id);
              if (tcb) throw new KernelError('conflict', `其他任务「${store.tasks.getTask(copy.taskId)?.title ?? copy.taskId}」中的合并目标 @${mergeTarget.handle} ${tcb}，无法合并`);
            }
          }
          recordFp(mergeTarget);
        }

        const affectedTasks = this.workspaceSync.computeAffectedTasksForPlan(task, seat, false);
        if (task.projectDir && !seat.ephemeral) {
          for (const copy of store.tasks.activeSeatsForMember(seat.memberId).filter((copy) => copy.taskId !== taskId)) {
            const cb = this.seatOps.outstandingWorkReason(copy.taskId, copy.id);
            if (cb) throw new KernelError('conflict', `其他任务「${store.tasks.getTask(copy.taskId)?.title ?? copy.taskId}」中的 @${seat.handle} ${cb}，无法执行工作区${mergeTarget ? '合并' : '解雇'}`);
          }
        }

        const expCount = mergeTarget && seat.memberId
          ? this.deps.experience.countSeatExperiences(seat.memberId)
          : undefined;
        const summary = mergeTarget
          ? [
            `移出${seat.memberId && task.projectDir ? '工作区花名册' : '本任务'}并合并到 @${mergeTarget.handle}`,
            ...(expCount !== undefined && expCount > 0 ? [`迁移 ${expCount} 条成员私有经验至 @${mergeTarget.handle}（按标题与分类去重）`] : []),
            `默认审查关系转接至 @${mergeTarget.handle}`,
          ]
          : [seat.memberId && task.projectDir ? '解雇并移出工作区花名册（同步退场该成员在其他活跃任务中的席位）' : '从本任务解雇临时成员'];

        items.push({
          kind: 'dismiss',
          seatId: seat.id,
          handle: seat.handle,
          ephemeral: Boolean(seat.ephemeral),
          scope: seat.memberId && task.projectDir ? 'workspace' : 'task',
          dismiss: {
            discardUnmergedWork: entry.dismiss.discardUnmergedWork,
            ...(mergeTarget ? { mergeIntoSeatId: mergeTarget.id, mergeIntoHandle: mergeTarget.handle } : {}),
          },
          changesSummary: summary,
          affectedTasks,
          ...(expCount !== undefined ? { experienceCount: expCount } : {}),
          before,
        });
      }
    }

    // Ensure any check handles mentioned in patches are also locked cleanly if needed
    for (const item of items) {
      for (const h of item.patch?.checks ?? []) {
        const s = activeByHandle.get(h);
        if (s) lockHandles.add(s.handle);
      }
    }

    return {
      rationale: parsed.rationale,
      items,
      fingerprints: [...fpBySeatId.values()],
      seatIds: [...fpBySeatId.keys()],
      lockHandles: [...lockHandles],
    };
  }

  async proposeRosterChange(
    taskId: TaskId,
    callerSeatId: SeatId,
    args: Record<string, unknown>,
    availableModels?: readonly BackendModelList[],
  ): Promise<{ gateSeq: BoardSeq; status: 'pending'; seatIds: SeatId[]; items: RosterChangePlanItem[] }> {
    const { store } = this.ctx;
    const plan = await this.buildRosterChangePlan(taskId, callerSeatId, args, availableModels);
    const caller = store.tasks.getSeat(taskId, callerSeatId)!;
    const now = this.ctx.now();
    this.deps.turns.flushSegment(taskId, callerSeatId);

    const supersededSeqs: BoardSeq[] = [];
    let gateEv!: BoardRecord;
    store.tx(() => {
      const targetIds = new Set(plan.seatIds);
      for (const old of store.gates.pendingGates(taskId, ['roster_change'])) {
        const gp = old.payload as StoredRosterChangeGate;
        if (gp.seatIds.some((id) => targetIds.has(id))) {
          store.gates.updatePayload(taskId, old.seq, supersededGatePayload(gp as unknown as Record<string, unknown> & { type: string }, '同成员已有新的变更提议，旧提议已自动作废。', now));
          supersededSeqs.push(old.seq);
        }
      }
      const payload: StoredRosterChangeGate = {
        type: 'roster_change',
        status: 'pending',
        rationale: plan.rationale,
        seatIds: plan.seatIds,
        items: plan.items,
        fingerprints: plan.fingerprints,
      };
      const labels = plan.items.map((it) => it.kind === 'dismiss'
        ? (it.dismiss?.mergeIntoHandle ? `合并 @${it.handle}→@${it.dismiss.mergeIntoHandle}` : `解雇 @${it.handle}`)
        : (it.patch?.ephemeral === false ? `转正 @${it.handle}` : `修订 @${it.handle}`));
      gateEv = store.gates.appendGate({
        taskId, from: { kind: 'seat', seatId: callerSeatId }, fromSnapshot: fromSnapshotOf(caller),
        body: `成员变更提议（${labels.join('、')}）：${plan.rationale}`,
        payload, createdAt: now,
      });
    });

    for (const seq of supersededSeqs) this.deps.gates.emitGateUpdated(taskId, seq);
    this.ctx.emit('board/appended', { event: gateEv });
    this.ctx.emit('kernel/notice', { level: 'info', message: `主控提交了成员变更提议 #${gateEv.seq}，请审批。`, taskId });
    return { gateSeq: gateEv.seq, status: 'pending', seatIds: plan.seatIds, items: plan.items };
  }

  async applyRosterChangeImmediate(
    taskId: TaskId,
    callerSeatId: SeatId,
    args: Record<string, unknown>,
    availableModels?: readonly BackendModelList[],
  ): Promise<{ status: 'approved'; mode: 'auto_applied'; auditSeq: BoardSeq; applied: RosterChangeAppliedItem[] }> {
    const plan = await this.buildRosterChangePlan(taskId, callerSeatId, args, availableModels);
    this.deps.turns.flushSegment(taskId, callerSeatId);
    const res = await executeRosterChangePlan(this.executorDeps(), taskId, null, plan, 'lead');
    if (res.status !== 'approved' || !res.auditSeq) {
      throw new KernelError('conflict', res.reason ?? '成员变更未生效，请重试');
    }
    return { status: 'approved', mode: 'auto_applied', auditSeq: res.auditSeq, applied: res.applied ?? [] };
  }

  async decideRosterChange(
    params: { taskId: TaskId; gateSeq: BoardSeq; decision: 'approve' | 'reject' },
    actor: 'user' | 'lead' = 'user',
  ): Promise<RosterChangeDecisionResult> {
    const { store } = this.ctx;
    const { taskId, gateSeq, decision } = params;
    if (decision !== 'approve' && decision !== 'reject') throw new KernelError('bad_request', `invalid decision: ${String(decision)}`);
    const task = requireTask(store, taskId);
    if (task.status === 'archived') throw new KernelError('conflict', '任务已归档（只读），不能处理成员变更提议');

    const gate = store.gates.getGateEvent(taskId, gateSeq);
    const gp = gate?.payload as StoredRosterChangeGate | null;
    if (!gate || gate.kind !== 'gate' || gp?.type !== 'roster_change') {
      throw new KernelError('not_found', `roster_change gate #${gateSeq} not found`);
    }
    if (gp.status === 'approved' && decision === 'approve' && typeof gp.receiptSeq === 'number') {
      return { gateSeq, status: 'approved', receiptSeq: gp.receiptSeq, ...(typeof gp.auditSeq === 'number' ? { auditSeq: gp.auditSeq } : {}) };
    }
    if (gp.status === 'rejected' && decision === 'reject' && typeof gp.receiptSeq === 'number') {
      return { gateSeq, status: 'rejected', receiptSeq: gp.receiptSeq };
    }
    if (gp.status === 'superseded') throw new KernelError('conflict', gp.resolution ?? `成员变更提议 #${gateSeq} 已失效，请重新发起`);
    if (gp.status === 'applying') throw new KernelError('conflict', `成员变更提议 #${gateSeq} 正在应用中，请稍候`);
    if (gp.status !== 'pending') throw new KernelError('conflict', `成员变更提议 #${gateSeq} 已处理（${gp.status}），不可更改`);

    const now = this.ctx.now();
    const actorLabel = actor === 'lead' ? '主控' : '用户';
    if (decision === 'reject') {
      let receipt!: BoardRecord;
      store.tx(() => {
        receipt = store.board.appendEvent({
          taskId, kind: 'system', from: { kind: 'kernel' }, body: `${actorLabel}拒绝了成员变更提议 #${gateSeq}。`,
          refs: [gateSeq], payload: { type: 'roster_change_decision', gateSeq, decision: 'reject' }, createdAt: now,
        });
        store.board.insertDelivery(taskId, receipt.seq, task.leadSeatId, 'lead');
        store.gates.updatePayload(taskId, gateSeq, { ...gp, status: 'rejected', decidedAt: now, receiptSeq: receipt.seq, resolution: `${actorLabel}拒绝了该变更提议` });
        store.tasks.touchTask(taskId, now);
      });
      this.deps.gates.emitGateUpdated(taskId, gateSeq);
      this.ctx.emit('board/appended', { event: store.board.getEvent(taskId, receipt.seq)! });
      this.ctx.drainQueue();
      return { gateSeq, status: 'rejected', receiptSeq: receipt.seq };
    }

    const lockHandles = new Set<string>();
    for (const fp of gp.fingerprints) lockHandles.add(fp.handle);
    for (const item of gp.items) {
      lockHandles.add(item.handle);
      if (item.dismiss?.mergeIntoHandle) lockHandles.add(item.dismiss.mergeIntoHandle);
      for (const h of item.patch?.checks ?? []) lockHandles.add(h);
    }
    return executeRosterChangePlan(this.executorDeps(), taskId, gateSeq, {
      rationale: gp.rationale,
      items: gp.items,
      fingerprints: gp.fingerprints,
      seatIds: gp.seatIds,
      lockHandles: [...lockHandles],
    }, actor);
  }

  private executorDeps() {
    return {
      ctx: this.ctx,
      deps: this.deps,
      state: this.state,
      workspaceSync: this.workspaceSync,
      seatOps: this.seatOps,
    };
  }
}
