import type {
  AbsPath, BoardSeq, MemberId, ModelRef, PermissionProfile, RosterChangePatchSpec, Seat, SeatCharter, SeatId, StaffingRow, Task, TaskId,
} from '@swarmide/shared';
import type { WorkspaceMember } from '../db/store';
import { KernelError } from '../errors';
import { newId } from '../util/ids';
import type { OrchestratorContext } from './context';
import { applyCharterPatch, clampRosterPermission, modelsEqual } from './roster-change';
import {
  makeSeat, resolveCheckTargets,
  type RosterServiceDeps, type RosterState,
} from './roster-shared';

export interface RosterSeatOpsPort {
  idleRosterSeatReason(task: Task | null, seat: Seat): string | null;
  seatBusyReason(seat: Seat): string | null;
  markDismissed(taskId: TaskId, seatId: SeatId, statusReason?: string, suppressRosterRefill?: boolean): Seat;
}

export interface AffectedTaskInfo {
  taskId: TaskId;
  title: string;
  idleCopy: boolean;
  seatId?: SeatId;
}

export interface WorkspacePatchSyncParams {
  liveTask: Task;
  cur: Seat;
  patch: RosterChangePatchSpec;
  promoting: boolean;
  nextCharter: SeatCharter;
  nextPermission: PermissionProfile;
  nextModel: ModelRef;
  liveById: ReadonlyMap<SeatId, Seat>;
  wmChecksFromPatch: string[] | undefined;
  changesSummary: string[];
  now: number;
  repoKey: string | null;
  touchSeat: (tid: TaskId, sid: SeatId) => void;
}

export interface WorkspacePatchSyncResult {
  skippedCopyTasks: Array<{ taskId: TaskId; title: string; reason: string }>;
  appendedEvents: Array<{ taskId: TaskId; seq: BoardSeq }>;
}

export interface WorkspaceRosterSyncPort {
  rosterSeat(taskId: TaskId, member: WorkspaceMember, now: number): Seat;
  registerHiredMember(task: Task, seat: Seat, row: StaffingRow, repoKey: string | null, now: number): void;
  publishHiredMembers(task: Task, hired: Seat[]): void;
  fillFromRoster(taskId: TaskId): void;
  leaveWorkspaceRoster(seat: Seat, cascade: boolean): Promise<void>;
  computeAffectedTasksForPlan(task: Task, seat: Seat, promoting: boolean): AffectedTaskInfo[];
  resolveRenameTargets(projectDir: AbsPath | null, curSeat: Seat, newHandle: string): Seat[];
  syncPatchedMemberInTx(params: WorkspacePatchSyncParams): WorkspacePatchSyncResult;
}

export class WorkspaceRosterSync implements WorkspaceRosterSyncPort {
  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: RosterServiceDeps,
    private readonly state: RosterState,
    private readonly seatOps: RosterSeatOpsPort,
  ) {}

  rosterSeat(taskId: TaskId, m: WorkspaceMember, now: number): Seat {
    return { ...makeSeat({
      taskId, handle: m.handle, role: 'member', charter: { ...m.charter, deliverables: [] },
      model: m.model, permission: clampRosterPermission(m.permission, m.access), access: m.access, ephemeral: false,
      lifecycle: 'active', candidateId: m.candidateId, createdAt: now,
    }), memberId: m.id };
  }

  registerHiredMember(task: Task, seat: Seat, row: StaffingRow, repoKey: string | null, now: number): void {
    if (!task.projectDir || seat.ephemeral) return;
    const { store } = this.ctx;
    const checksHandles = seat.checks
      .map((id) => store.tasks.getSeat(task.id, id))
      .filter((target): target is Seat => Boolean(target && target.role === 'member' && !target.ephemeral && target.lifecycle !== 'dismissed'
        && (!target.memberId || store.tasks.workspaceMember(target.memberId))))
      .map((target) => target.handle);
    store.tasks.upsertWorkspaceMember({
      projectDir: task.projectDir, repoKey, handle: seat.handle, charter: row.charter, model: row.model,
      sourceTaskId: task.id, sourceSeatId: seat.id,
      permission: clampRosterPermission(row.permission, row.access), access: row.access, candidateId: row.candidateId, checksHandles,
    }, now);
  }

  publishHiredMembers(task: Task, hired: Seat[]): void {
    const { projectDir } = task;
    if (!projectDir) return;
    const { store } = this.ctx;
    const ids = new Set(hired.map((seat) => seat.memberId));
    const changed = store.tx(() => {
      const roster = store.tasks.workspaceMembers(projectDir);
      return store.tasks.liveWorkspaceTasks(projectDir).flatMap((other) => other.id === task.id ? [] : roster
        .filter((member) => ids.has(member.id) && !store.tasks.seatByHandle(other.id, member.handle))
        .flatMap((member) => this.insertRosterCopy(other.id, member, roster, this.ctx.now())));
    });
    for (const seat of changed) this.ctx.emit('seat/updated', { seat });
  }

  private rosterSeatIdsByHandle(taskId: TaskId, roster: readonly WorkspaceMember[]): Map<string, SeatId> {
    const activeMembers = new Set(roster.map((member) => member.id));
    return new Map(this.ctx.store.tasks.listSeats(taskId)
      .filter((seat) => seat.lifecycle !== 'dismissed' && seat.memberId && activeMembers.has(seat.memberId))
      .map((seat) => [seat.handle, seat.id]));
  }

  private insertRosterCopy(taskId: TaskId, member: WorkspaceMember, roster: WorkspaceMember[], now: number): Seat[] {
    const { store } = this.ctx;
    if (store.tasks.isRosterRefillSuppressed(taskId, member.id)) return [];
    const copy = this.rosterSeat(taskId, member, now);
    store.tasks.insertSeat(copy, { inheritedFromRoster: true });
    const idByHandle = this.rosterSeatIdsByHandle(taskId, roster);
    const checks = resolveCheckTargets(member.checksHandles, idByHandle, copy.id);
    if (checks.length) store.tasks.addChecks(taskId, copy.id, checks);
    const touched: SeatId[] = [copy.id];
    for (const m of roster) {
      const cid = m.checksHandles.includes(member.handle) ? idByHandle.get(m.handle) : undefined;
      if (cid && cid !== copy.id) { store.tasks.addChecks(taskId, cid, [copy.id]); touched.push(cid); }
    }
    return touched.map((id) => store.tasks.getSeat(taskId, id)!);
  }

  fillFromRoster(taskId: TaskId): void {
    const { store } = this.ctx;
    const task = store.tasks.getTask(taskId);
    if (!task?.projectDir || (task.status !== 'active' && task.status !== 'paused')) return;
    const roster = store.tasks.workspaceMembers(task.projectDir);
    const lead = store.tasks.getSeat(taskId, task.leadSeatId);
    const changed: Seat[] = [];
    store.tx(() => {
      for (const m of roster) {
        if (m.handle !== lead?.handle && !store.tasks.seatByHandle(taskId, m.handle)) changed.push(...this.insertRosterCopy(taskId, m, roster, this.ctx.now()));
      }
    });
    for (const s of changed) this.ctx.emit('seat/updated', { seat: s });
  }

  private async retireRosterCopy(taskId: TaskId, seatId: SeatId): Promise<string | null> {
    const { store } = this.ctx;
    const live = () => {
      const t = store.tasks.getTask(taskId), s = store.tasks.getSeat(taskId, seatId);
      return t && (t.status === 'active' || t.status === 'paused') && s && s.lifecycle !== 'dismissed' && s.lifecycle !== 'proposed' ? s : null;
    };
    let copy = live();
    if (!copy) return null;
    const busy = this.seatOps.seatBusyReason(copy);
    if (busy) return busy;
    if (copy.worktree) {
      const wtPath = copy.worktree.path;
      this.state.retiring.add(seatId);
      let kept: string | null = null;
      try {
        try { await this.ctx.worktrees.removeSeatWorktree(taskId, seatId, { discardUnmergedWork: false }); }
        catch (err) { kept = `工作树有未合入的改动（${err instanceof Error ? err.message : String(err)}）`; return kept; }
        finally { const wt = store.runtime.worktreeByPath(wtPath); if (wt) this.ctx.emit('worktree/updated', { worktree: wt }); }
        copy = live();
        if (!copy) return null;
        kept = this.seatOps.seatBusyReason(copy);
        if (kept) {
          if (copy.currentSessionId) await this.deps.sessions.dropSeatSession(copy);
          else this.ctx.emit('seat/updated', { seat: copy });
          return kept;
        }
      } finally { this.state.retiring.delete(seatId); if (kept) this.ctx.drainQueue(); }
    }
    const sid = copy.currentSessionId;
    this.seatOps.markDismissed(taskId, seatId);
    if (sid) await this.deps.sessions.closeSession(sid);
    return null;
  }

  async leaveWorkspaceRoster(seat: Seat, cascade: boolean): Promise<void> {
    const { store } = this.ctx;
    const task = store.tasks.getTask(seat.taskId);
    if (!task?.projectDir || task.status === 'archived' || seat.role !== 'member' || seat.lifecycle === 'proposed' || seat.ephemeral) return;
    const member = store.tasks.workspaceMember(seat.memberId);
    if (!member) {
      if (seat.memberId && cascade) this.fillFromRoster(seat.taskId);
      return;
    }
    if (!cascade && store.tasks.isInheritedRosterSeat(seat.taskId, seat.id)) return;
    store.tx(() => store.tasks.retireWorkspaceMember(member.id, this.ctx.now()));
    if (!cascade) return;
    const targets = store.tasks.activeSeatsForMember(member.id).filter((copy) => copy.taskId !== seat.taskId);
    const kept: { taskId: TaskId; reason: string }[] = [];
    for (const copy of targets) { const r = await this.retireRosterCopy(copy.taskId, copy.id); if (r) kept.push({ taskId: copy.taskId, reason: r }); }
    const titled: string[] = [];
    for (const k of kept) {
      const t = store.tasks.getTask(k.taskId);
      if (!t) continue;
      titled.push(`「${t.title}」（${k.reason}）`);
      if (t.status === 'archived') continue;
      this.ctx.emit('board/appended', { event: store.board.appendEvent({ taskId: k.taskId, kind: 'system', from: { kind: 'kernel' }, body: `@${seat.handle} 已在会话「${task.title}」中被解雇并移出工作区成员名单；本会话的 @${seat.handle} ${k.reason}，暂未同步解雇，收尾后可手动解雇。`, payload: { type: 'workspace_member_dismissed', seatId: seat.id, handle: seat.handle, sourceTaskId: task.id, reason: k.reason }, createdAt: this.ctx.now() }) });
    }
    if (titled.length) this.ctx.emit('kernel/notice', { level: 'warn', message: `@${seat.handle} 已移出工作区成员名单，以下会话中的 @${seat.handle} 未同步解雇：${titled.join('；')}。`, taskId: seat.taskId });
  }

  computeAffectedTasksForPlan(
    task: Task,
    seat: Seat,
    promoting: boolean,
  ): AffectedTaskInfo[] {
    if (!task.projectDir || (seat.ephemeral && !promoting)) return [];
    const { store } = this.ctx;
    const out: AffectedTaskInfo[] = [];
    if (promoting) {
      for (const other of store.tasks.liveWorkspaceTasks(task.projectDir)) {
        if (other.id !== task.id && !store.tasks.seatByHandle(other.id, seat.handle)) {
          out.push({ taskId: other.id, title: other.title, idleCopy: true });
        }
      }
    } else {
      for (const copy of store.tasks.activeSeatsForMember(seat.memberId).filter((copy) => copy.taskId !== task.id)) {
        const other = store.tasks.getTask(copy.taskId);
        if (other) out.push({ taskId: other.id, title: other.title, idleCopy: this.seatOps.idleRosterSeatReason(other, copy) === null, seatId: copy.id });
      }
    }
    return out;
  }

  resolveRenameTargets(projectDir: AbsPath | null, seat: Seat, newHandle: string): Seat[] {
    if (!projectDir || seat.role !== 'member') return [seat];
    const { store } = this.ctx;
    if (this.state.isHandleClaimed(projectDir, newHandle)) throw new KernelError('conflict', `工作区正在审批同名成员 @${newHandle}，请稍后再试或换一个名称`);
    if (store.tasks.workspaceMembers(projectDir).some((member) => member.handle === newHandle)) throw new KernelError('conflict', `工作区已有成员 @${newHandle}，请换一个名称`);
    if (!store.tasks.workspaceMember(seat.memberId)) return [seat];
    if (store.tasks.workspaceHandleInUse(projectDir, newHandle)) throw new KernelError('conflict', `工作区其他会话已存在成员 @${newHandle}，请换一个名称`);
    const targets = [seat, ...store.tasks.activeSeatsForMember(seat.memberId).filter((other) => other.id !== seat.id)];
    if (targets.some((other) => store.tasks.seatByHandle(other.taskId, newHandle))) {
      throw new KernelError('conflict', `成员所在任务已存在 @${newHandle}，请换一个名称`);
    }
    return targets;
  }

  syncPatchedMemberInTx(params: WorkspacePatchSyncParams): WorkspacePatchSyncResult {
    const { store } = this.ctx;
    const { liveTask, cur, patch, promoting, nextCharter, nextPermission, nextModel, liveById, wmChecksFromPatch, changesSummary, now, repoKey, touchSeat } = params;
    const skippedCopyTasks: Array<{ taskId: TaskId; title: string; reason: string }> = [];
    const appendedEvents: Array<{ taskId: TaskId; seq: BoardSeq }> = [];
    if (!liveTask.projectDir || (cur.ephemeral && !promoting)) return { skippedCopyTasks, appendedEvents };

    const existingWm = store.tasks.workspaceMember(cur.memberId);
    if (!promoting && !existingWm) return { skippedCopyTasks, appendedEvents };
    const memberId = existingWm?.id ?? (newId('mem') as MemberId);
    // Apply workspace patch onto existingWm (never overwrite unpatched workspace fields from a diverged task copy!).
    const wmCharter = !promoting && existingWm ? applyCharterPatch(existingWm.charter, patch.charter) : nextCharter;
    const wmPermission = clampRosterPermission(
      !promoting && existingWm ? (patch.permission ?? existingWm.permission) : nextPermission,
      !promoting && existingWm ? existingWm.access : cur.access,
    );
    const wmModel = !promoting && existingWm ? (patch.model ?? existingWm.model) : nextModel;
    const currentPermanentChecks = cur.checks
      .map((id) => liveById.get(id))
      .filter((s): s is Seat => Boolean(s && !s.ephemeral && s.handle !== cur.handle && store.tasks.workspaceMember(s.memberId)))
      .map((s) => s.handle);
    const wmChecks = wmChecksFromPatch !== undefined
      ? wmChecksFromPatch
      : (!promoting && existingWm ? existingWm.checksHandles : currentPermanentChecks);

    const memberUpdate = {
      id: memberId, projectDir: liveTask.projectDir, repoKey,
      handle: cur.handle,
      charter: wmCharter,
      model: wmModel,
      permission: wmPermission,
      access: !promoting && existingWm ? existingWm.access : cur.access,
      candidateId: !promoting && existingWm ? existingWm.candidateId : cur.candidateId,
      checksHandles: [...new Set(wmChecks)].filter((h) => h !== cur.handle),
    };
    store.tasks.upsertWorkspaceMember(promoting
      ? { ...memberUpdate, sourceTaskId: cur.taskId, sourceSeatId: cur.id }
      : memberUpdate, now);

    if (promoting) {
      const roster = store.tasks.workspaceMembers(liveTask.projectDir);
      const member = roster.find((m) => m.id === memberId)!;
      for (const other of store.tasks.liveWorkspaceTasks(liveTask.projectDir)) {
        if (other.id !== liveTask.id && !store.tasks.seatByHandle(other.id, cur.handle)) {
          for (const inserted of this.insertRosterCopy(other.id, member, roster, now)) touchSeat(other.id, inserted.id);
        }
      }
      return { skippedCopyTasks, appendedEvents };
    }

    const updatedRoster = store.tasks.workspaceMembers(liveTask.projectDir);
    const updatedWm = updatedRoster.find((member) => member.id === memberId)!;
    for (const copy of store.tasks.activeSeatsForMember(memberId)) {
      if (copy.taskId === liveTask.id) continue;
      const other = store.tasks.getTask(copy.taskId)!;
      const notIdleReason = this.seatOps.idleRosterSeatReason(other, copy);
      if (notIdleReason === null) {
        const copyModelChanged = !modelsEqual(copy.model, wmModel);
        if (copyModelChanged) store.tasks.switchModelSegment(other.id, copy.id, wmModel, now);
        store.tasks.updateSeat(other.id, copy.id, {
          charter: { ...wmCharter, deliverables: [] },
          permission: wmPermission,
          ...(copyModelChanged ? { model: wmModel } : {}),
        });
        const otherIdByHandle = this.rosterSeatIdsByHandle(other.id, updatedRoster);
        store.tasks.setChecks(other.id, copy.id, resolveCheckTargets(updatedWm.checksHandles, otherIdByHandle, copy.id));
        touchSeat(other.id, copy.id);
      } else {
        skippedCopyTasks.push({ taskId: other.id, title: other.title, reason: notIdleReason });
        const noteEv = store.board.appendEvent({
          taskId: other.id, kind: 'system', from: { kind: 'kernel' },
          body: `工作区成员 @${cur.handle} 已在任务「${liveTask.title}」中修订（${changesSummary.join('；')}）；本任务中的 @${cur.handle} ${notIdleReason}，未热改，仍保持原有配置。`,
          payload: { type: 'workspace_member_revised', handle: cur.handle, sourceTaskId: liveTask.id, changes: changesSummary, reason: notIdleReason },
          createdAt: now,
        });
        appendedEvents.push({ taskId: other.id, seq: noteEv.seq });
      }
    }
    return { skippedCopyTasks, appendedEvents };
  }
}
