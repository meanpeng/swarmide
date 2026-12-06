import {
  DECISION_GATE_KINDS,
  type AbsPath, type BackendModelList, type BoardEvent, type BoardSeq, type ClearIdleRosterResult, type CreatedTaskSnapshot, type EngineSessionId,
  type MentionCandidate, type ModelRef, type PermissionProfile,
  type ProjectId, type Seat, type SeatId, type StaffingRow, type TalentCandidate, type Task, type TaskId, type WorktreeInfo,
  type DecisionOwner, type TaskSnapshot, type TaskSummary,
} from '@swarmide/shared';
import { emptyCharter, type Store, type WorkspaceMember } from '../db/store';
import { KernelError } from '../errors';
import { normalizeProjectDir } from '../experience/similarity';
import type { RosterSync } from '../roster/roster';
import { newId } from '../util/ids';
import type { GitCheckpoint } from '../worktree/checkpoints';
import type { CheckpointForkOrigin } from './checkpoints';
import { fromSnapshotOf, isLeadFullAccess, type OrchestratorContext, RECOVERABLE_RUNTIMES, requeueStuckMail, stuckMailOfSeat } from './context';
import { formatHiringModelDisabledError, isHiringModelDisabled, readStoredHiringModelSettings } from './hiring-models';
import type { DecisionGates } from './gates';
import type { TurnStream } from './turn-stream';
import type { WorktreeFlow } from './worktree-flow';

export interface RosterServiceDeps {
  readonly turns: TurnStream;
  readonly gates: DecisionGates;
  readonly wtFlow: WorktreeFlow;
  readonly roster: RosterSync;
  readonly sessions: {
    closeSession(sessionId: EngineSessionId): Promise<void>;
    dropSeatSession(seat: Seat): Promise<void>;
    hasActiveContextAction(seatId: SeatId): boolean;
    reconcileDeadSessions(now: number): void;
    revokeTaskMcp(taskId: TaskId): void;
    revokeSeatMcp(seatId: SeatId): void;
  };
  isAssigning(seatId: SeatId): boolean;
  cancelReviewChecks(taskId: TaskId, checkerId?: SeatId): Promise<void>;
  clearSteerLock(seatId: SeatId): void;
  reconcileEscalations(taskId: TaskId): BoardSeq[];
  getTaskSnapshot(taskId: TaskId): TaskSnapshot;
  /** Stop terminals of a task (or one seat) before their worktree directories are removed. */
  closeTerminals(taskId: TaskId, seatId?: SeatId): Promise<void>;
  afterExperienceMigration(projectDir: AbsPath, newHandle: string, taskId: TaskId | null): void;
}

export function taskParticipantIds(store: Store, taskId: TaskId): Set<SeatId> {
  const rows = store.kernelDb.all(
    `SELECT seat_id FROM assignments WHERE task_id = ?
     UNION SELECT checker_seat_id AS seat_id FROM assignment_checkers WHERE task_id = ?
     UNION SELECT checker_seat_id AS seat_id FROM review_verdicts WHERE task_id = ?
     UNION SELECT d.seat_id FROM deliveries d JOIN board_events e ON e.task_id = d.task_id AND e.seq = d.seq
       WHERE d.task_id = ? AND e.kind = 'review_request'
     UNION SELECT from_seat_id AS seat_id FROM board_events
       WHERE task_id = ? AND from_kind = 'seat' AND kind = 'agent_message' AND trim(body) <> ''
     UNION SELECT seat_id FROM brainstorm_entries WHERE task_id = ?`,
    taskId, taskId, taskId, taskId, taskId, taskId,
  );
  return new Set(rows.map((row) => row.seat_id as SeatId));
}

const IDLE_ROSTER_CLEARED = 'idle_roster_cleared';

const rosterKey = (projectDir: AbsPath, handle: string) => `${projectDir}\u0000${handle}`;

function makeSeat(p: Pick<Seat, 'taskId' | 'handle' | 'role' | 'charter' | 'model' | 'permission' | 'access' | 'lifecycle' | 'candidateId' | 'createdAt'> & { id?: SeatId }): Seat {
  return {
    id: p.id ?? (newId('seat') as SeatId),
    taskId: p.taskId, handle: p.handle, role: p.role, charter: p.charter, model: p.model,
    permission: p.permission, access: p.access, lifecycle: p.lifecycle, runtime: 'idle',
    checks: [], candidateId: p.candidateId, currentSessionId: null, worktree: null,
    lastReadSeq: null, statusReason: null, createdAt: p.createdAt, dismissedAt: null,
  };
}

export class RosterService {
  private readonly rosterLocks = new Map<string, Promise<void>>();
  private readonly hiringClaims = new Set<string>();
  private readonly retiring = new Set<SeatId>();

  constructor(private readonly ctx: OrchestratorContext, private readonly deps: RosterServiceDeps) {}

  isRetiring(seatId: SeatId): boolean { return this.retiring.has(seatId); }

  listTasks(opts: { query?: string; includeArchived?: boolean } = {}): TaskSummary[] {
    const { store } = this.ctx;
    const q = opts.query?.trim().toLowerCase() ?? '';
    return store.listTasks(opts.includeArchived === true)
      .filter((t) => !q || t.title.toLowerCase().includes(q) || (t.projectDir ?? '').toLowerCase().includes(q))
      .map((t) => {
        const seats = store.listSeats(t.id);
        return {
          id: t.id, title: t.title, status: t.status, projectDir: t.projectDir,
          memberHandles: seats.filter((s) => s.role === 'member' && s.lifecycle === 'active').map((s) => s.handle),
          anyRunning: seats.some((s) => s.lifecycle === 'active' && (s.runtime === 'running' || s.runtime === 'queued' || s.runtime === 'awaiting_approval')),
          pendingApprovals: store.pendingApprovals(t.id).length,
          pendingDecisionGates: store.pendingGates(t.id, DECISION_GATE_KINDS).filter((e) => (e.payload as DecisionOwner).decisionOwner !== 'lead').length,
          failedSeatCount: seats.filter((s) => s.lifecycle === 'active' && (s.runtime === 'failed' || s.runtime === 'quota_blocked')).length,
          updatedAt: t.updatedAt,
        };
      });
  }

  async createTask(
    params: { title?: string; projectDir: AbsPath | null; lead: ModelRef; permission: PermissionProfile },
    fork?: { checkpoint: GitCheckpoint | null; origin: CheckpointForkOrigin; repo: string | null },
  ): Promise<CreatedTaskSnapshot> {
    const { store } = this.ctx;
    const proj = params.projectDir ? await this.ctx.worktrees.inspectProject(params.projectDir) : null;
    const now = this.ctx.now();
    const taskId = newId('tsk') as TaskId;
    const leadSeat = makeSeat({
      taskId, handle: '主控', role: 'lead',
      charter: { ...emptyCharter(), responsibility: '任务主理：理解目标、决定单聊或按需定岗雇佣、跨模型分工与验收把关' },
      model: params.lead, permission: params.permission, access: 'write', lifecycle: 'active', candidateId: null, createdAt: now,
    });
    const title = params.title?.trim() || '新任务';
    const roster = params.projectDir ? store.workspaceMembers(params.projectDir).filter((m) => m.handle !== leadSeat.handle) : [];
    const inherited = roster.map((m): [SeatId, Seat] => [m.sourceSeatId, this.rosterSeat(taskId, m, now)]);

    let forkEvent: BoardEvent | undefined;
    const register = (worktree?: WorktreeInfo) => store.tx(() => {
      const projectId = params.projectDir
        ? store.upsertProject(newId('prj') as ProjectId, proj?.repoRoot ?? params.projectDir, proj?.repoHash ?? null, now)
        : null;
      store.insertTask({ id: taskId, title, projectId, projectDir: params.projectDir, status: 'active', leadSeatId: leadSeat.id, createdAt: now, updatedAt: now });
      store.insertSeat(leadSeat);
      for (const [srcId, seat] of inherited) { store.insertSeat(seat); store.setRosterOrigin(taskId, seat.id, srcId); }
      const idsByHandle = new Map(inherited.map(([, s]) => [s.handle, s.id]));
      for (const m of roster) {
        const checkerId = idsByHandle.get(m.handle)!;
        const checks = m.checksHandles.map((h) => idsByHandle.get(h)).filter((id): id is SeatId => Boolean(id) && id !== checkerId);
        if (checks.length) store.setChecks(taskId, checkerId, checks);
      }
      if (proj) store.updateTaskExt(taskId, { repoRoot: proj.repoRoot, targetBranch: proj.targetBranch, nonGit: !proj.isGit, mainDirtyAtStart: proj.dirty });
      store.reindexTaskTitle(taskId, title);
      if (worktree) {
        store.updateTask(taskId, { integrationBranch: worktree.branch, baseSha: worktree.baseSha }, now);
        store.insertWorktree(worktree);
      }
      if (fork) {
        forkEvent = store.appendEvent({
          taskId, kind: 'system', from: { kind: 'kernel' }, createdAt: now,
          body: `从历史任务第 #${fork.origin.sourceTurnSeq} 回合${fork.origin.phase === 'after' ? '结束后' : '开始前'}分叉${worktree ? '，已建立独立工作树' : ''}。`,
          payload: fork.origin,
        });
      }
    });
    if (fork?.checkpoint && proj?.repoRoot !== fork.repo) throw new KernelError('conflict', '源任务的工作区已离开检查点所在的仓库');
    const forkWorktree = fork?.checkpoint && proj
      ? await this.ctx.worktrees.createForkIntegration(taskId, proj, fork.checkpoint, register)
      : null;
    if (!forkWorktree) register();

    this.ctx.emit('task/updated', { task: store.getTask(taskId)! });
    if (forkWorktree) this.ctx.emit('worktree/updated', { worktree: forkWorktree });
    if (forkEvent) this.ctx.emit('board/appended', { event: forkEvent });
    this.ctx.emit('seat/updated', { seat: leadSeat });
    const inheritedSeatIds: CreatedTaskSnapshot['inheritedSeatIds'] = {};
    for (const [srcId, seat] of inherited) {
      inheritedSeatIds[srcId] = seat.id;
      this.ctx.emit('seat/updated', { seat: store.getSeat(taskId, seat.id)! });
    }
    if (proj?.isGit && proj.dirty && !fork) {
      this.ctx.emit('kernel/notice', { level: 'info', message: '主工作区存在未提交改动；后续写岗工作树将从当前 HEAD 拉出，不包含这些未提交改动。', taskId });
    }
    return { ...this.deps.getTaskSnapshot(taskId), inheritedSeatIds };
  }

  renameTask(taskId: TaskId, title: string): Task {
    const { store } = this.ctx;
    const clean = title.trim();
    if (!clean) throw new KernelError('bad_request', 'title must not be empty');
    if (!store.getTask(taskId)) throw new KernelError('not_found', `task ${taskId} not found`);
    store.tx(() => {
      store.pinLegacySourcesForTask(taskId);
      store.updateTask(taskId, { title: clean }, this.ctx.now());
      store.reindexTaskTitle(taskId, clean);
    });
    const updated = store.getTask(taskId)!;
    this.ctx.emit('task/updated', { task: updated });
    return updated;
  }

  async archiveTask(taskId: TaskId): Promise<Task> {
    const { store } = this.ctx;
    if (!store.getTask(taskId)) throw new KernelError('not_found', `task ${taskId} not found`);
    store.updateTask(taskId, { status: 'archived' }, this.ctx.now());
    const checksStopped = this.deps.cancelReviewChecks(taskId);
    this.deps.sessions.revokeTaskMcp(taskId);
    for (const turn of this.deps.turns.cancelPendingStartupTurns(taskId)) {
      this.deps.clearSteerLock(turn.seatId);
      store.setDeliveryState(taskId, turn.seatId, turn.deliveredSeqs, turn.launchState === 'sending' ? 'unknown_outcome' : 'pending', this.ctx.now());
      store.updateSeat(taskId, turn.seatId, { runtime: 'idle' });
      this.ctx.emit('seat/updated', { seat: store.getSeat(taskId, turn.seatId)! });
    }
    for (const s of store.listSeats(taskId)) if (s.currentSessionId) await this.deps.sessions.closeSession(s.currentSessionId);
    await checksStopped;
    await this.deps.closeTerminals(taskId);
    await this.deps.wtFlow.settled(taskId);
    await this.deps.wtFlow.cleanupTask(taskId, (seat) => this.deps.sessions.dropSeatSession(seat));
    const updated = store.getTask(taskId)!;
    this.ctx.emit('task/updated', { task: updated });
    return updated;
  }

  mentionCandidates(taskId: TaskId): MentionCandidate[] {
    if (!this.ctx.store.getTask(taskId)) throw new KernelError('not_found', `task ${taskId} not found`);
    return this.ctx.store.listSeats(taskId)
      .filter((s) => s.role === 'member' && s.lifecycle === 'active')
      .map((s) => ({ taskId: s.taskId, seatId: s.id, handle: s.handle, backend: s.model.backend, modelId: s.model.modelId, effort: s.model.effort, runtime: s.runtime }));
  }

  workspaceMentionCandidates(projectDir: AbsPath): MentionCandidate[] {
    return this.ctx.store.workspaceMembers(projectDir).map((s) => ({
      taskId: s.sourceTaskId, seatId: s.sourceSeatId, handle: s.handle,
      backend: s.model.backend, modelId: s.model.modelId, effort: s.model.effort, runtime: 'idle',
    }));
  }

  proposeStaffing(
    taskId: TaskId,
    callerSeatId: SeatId,
    rationale: string | undefined,
    rows: StaffingRow[],
    availableModels?: readonly BackendModelList[],
  ): { proposalSeq: BoardSeq; proposedSeats: Seat[] } {
    const { store } = this.ctx;
    if (!store.getTask(taskId)) throw new KernelError('not_found', `task ${taskId} not found`);
    const caller = store.getSeat(taskId, callerSeatId);
    if (!caller || caller.role !== 'lead') throw new KernelError('bad_request', 'only the lead seat may propose staffing');
    if (!Array.isArray(rows) || rows.length === 0) throw new KernelError('bad_request', 'staffing proposal must include at least one row');

    const normalized = rows.map(normalizeStaffingRow);
    const hiring = readStoredHiringModelSettings(store);
    const toLead = isLeadFullAccess(store, taskId);
    const seen = new Set<string>();
    for (const r of normalized) {
      if (!r.handle) throw new KernelError('bad_request', 'seat handle must not be empty');
      if (seen.has(r.handle)) throw new KernelError('bad_request', `duplicate handle in proposal: ${r.handle}`);
      seen.add(r.handle);
      if (store.seatByHandle(taskId, r.handle)) throw new KernelError('conflict', `handle '${r.handle}' is already in use in this task`);
      if (isHiringModelDisabled(hiring, r.model.backend, r.model.modelId)) {
        throw new KernelError('bad_request', formatHiringModelDisabledError(r.model.backend, r.model.modelId, availableModels, hiring));
      }
    }

    const now = this.ctx.now();
    this.deps.turns.flushSegment(taskId, callerSeatId);
    let gateEvent!: BoardEvent;
    const proposedSeats: Seat[] = [];
    store.tx(() => {
      gateEvent = store.appendEvent({
        taskId, kind: 'gate', from: { kind: 'seat', seatId: callerSeatId }, fromSnapshot: fromSnapshotOf(caller),
        body: rationale?.trim() || `提议雇佣 ${normalized.length} 个岗位：${normalized.map((r) => r.handle).join('、')}`,
        payload: { type: 'staffing_proposal', status: 'pending', ...(toLead ? { decisionOwner: 'lead' } : {}), rationale: rationale?.trim() || undefined, rows: normalized },
        createdAt: now,
      });
      for (const r of normalized) {
        const seat = makeSeat({ taskId, handle: r.handle, role: 'member', charter: r.charter, model: r.model, permission: r.permission, access: r.access, lifecycle: 'proposed', candidateId: r.candidateId, createdAt: now });
        store.insertSeat(seat, { proposalSeq: gateEvent.seq });
        proposedSeats.push(seat);
      }
    });
    this.ctx.emit('board/appended', { event: gateEvent });
    for (const s of proposedSeats) this.ctx.emit('seat/updated', { seat: s });
    return { proposalSeq: gateEvent.seq, proposedSeats };
  }

  async decideStaffing(params: { taskId: TaskId; proposalSeq: BoardSeq; decision: 'approve' | 'reject'; rows?: StaffingRow[] }, actor: 'user' | 'lead' = 'user'): Promise<{ seats: Seat[] }> {
    const { store } = this.ctx;
    const task = store.getTask(params.taskId);
    if (!task) throw new KernelError('not_found', `task ${params.taskId} not found`);
    if (task.status === 'archived') throw new KernelError('conflict', '任务已归档（只读），不能处理招聘提议');
    const prop = store.proposal(params.taskId, params.proposalSeq);
    if (!prop) throw new KernelError('not_found', `staffing proposal #${params.proposalSeq} not found`);
    if (prop.status !== 'pending') throw new KernelError('conflict', `staffing proposal #${params.proposalSeq} already ${prop.status}`);

    const gateEv = store.getEvent(params.taskId, params.proposalSeq);
    const origRows = gateEv?.payload && typeof gateEv.payload === 'object' && Array.isArray((gateEv.payload as { rows?: unknown }).rows)
      ? (gateEv.payload as { rows: StaffingRow[] }).rows : [];
    const effectiveRows = (params.rows?.length ? params.rows : origRows).map(normalizeStaffingRow);
    const now = this.ctx.now();
    const actorLabel = actor === 'lead' ? '主控' : '用户';
    const proposalSeats = store.listSeats(params.taskId).filter((s) => store.seatExt(params.taskId, s.id).proposalSeq === params.proposalSeq && s.lifecycle === 'proposed');

    if (params.decision === 'reject') {
      let noticeEv!: BoardEvent;
      store.tx(() => {
        if (gateEv?.payload && typeof gateEv.payload === 'object') {
          store.updateEventPayload(params.taskId, params.proposalSeq, { ...(gateEv.payload as Record<string, unknown>), status: 'rejected', decidedAt: now });
        }
        for (const s of proposalSeats) store.updateSeat(params.taskId, s.id, { lifecycle: 'dismissed', dismissedAt: now, statusReason: `${actorLabel}拒绝了该招聘提议` });
        noticeEv = store.appendEvent({
          taskId: params.taskId, kind: 'system', from: { kind: 'kernel' }, body: `${actorLabel}拒绝了招聘计划 #${params.proposalSeq}。`,
          refs: [params.proposalSeq], payload: { type: 'staffing_decision', proposalSeq: params.proposalSeq, decision: 'reject' }, createdAt: now,
        });
        store.insertDelivery(params.taskId, noticeEv.seq, task.leadSeatId, 'lead');
      });
      for (const s of proposalSeats) this.ctx.emit('seat/updated', { seat: store.getSeat(params.taskId, s.id)! });
      if (gateEv) this.ctx.emit('board/updated', { event: store.getEvent(params.taskId, params.proposalSeq)! });
      this.ctx.emit('board/appended', { event: store.getEvent(params.taskId, noticeEv.seq)! });
      this.fillFromRoster(params.taskId);
      this.ctx.drainQueue();
      return { seats: [] };
    }

    const claims: string[] = [];
    if (task.projectDir) {
      const onRoster = new Set(store.workspaceMembers(task.projectDir).map((m) => m.handle));
      for (const r of effectiveRows) {
        const key = rosterKey(task.projectDir, r.handle);
        if (onRoster.has(r.handle)) throw new KernelError('conflict', `工作区已有岗位 @${r.handle}（已在其他会话招聘），请拒绝该提议或改用其他名称`);
        if (this.hiringClaims.has(key)) throw new KernelError('conflict', `工作区正在另一个会话批准 @${r.handle}，同名岗位只能有一个，请拒绝该提议或改用其他名称`);
        claims.push(key);
      }
    }
    for (const k of claims) this.hiringClaims.add(k);
    try { return await this.approveStaffing(task, params.proposalSeq, gateEv, effectiveRows, proposalSeats, now, actorLabel); }
    finally { for (const k of claims) this.hiringClaims.delete(k); }
  }

  private async approveStaffing(task: Task, proposalSeq: BoardSeq, gateEv: BoardEvent | null, effectiveRows: StaffingRow[], proposalSeats: Seat[], now: number, actorLabel: string): Promise<{ seats: Seat[] }> {
    const { store } = this.ctx;
    const approvedSeats: Seat[] = [];
    store.tx(() => {
      if (gateEv?.payload && typeof gateEv.payload === 'object') {
        store.updateEventPayload(task.id, proposalSeq, { ...(gateEv.payload as Record<string, unknown>), status: 'approved', rows: effectiveRows, decidedAt: now });
      }
      const byHandle = new Map(proposalSeats.map((s) => [s.handle, s]));
      const keptIds = new Set<SeatId>();
      for (const r of effectiveRows) {
        const existing = byHandle.get(r.handle);
        if (existing) {
          keptIds.add(existing.id);
          store.updateSeat(task.id, existing.id, { charter: r.charter, model: r.model, permission: r.permission, access: r.access, candidateId: r.candidateId, lifecycle: 'approved', statusReason: null });
          approvedSeats.push(store.getSeat(task.id, existing.id)!);
        } else {
          if (store.seatByHandle(task.id, r.handle)) throw new KernelError('conflict', `handle '${r.handle}' is already active in this task`);
          const seat = makeSeat({ taskId: task.id, handle: r.handle, role: 'member', charter: r.charter, model: r.model, permission: r.permission, access: r.access, lifecycle: 'approved', candidateId: r.candidateId, createdAt: now });
          store.insertSeat(seat, { proposalSeq });
          approvedSeats.push(seat);
        }
      }
      for (const s of proposalSeats) if (!keptIds.has(s.id)) store.updateSeat(task.id, s.id, { lifecycle: 'dismissed', dismissedAt: now });
      const handleToId = new Map(store.listSeats(task.id).filter((s) => s.lifecycle !== 'dismissed').map((s) => [s.handle, s.id]));
      for (const r of effectiveRows) {
        const cid = handleToId.get(r.handle);
        const targets = cid ? r.checks.map((h) => handleToId.get(h)).filter((id): id is SeatId => Boolean(id) && id !== cid) : [];
        if (cid && targets.length) store.setChecks(task.id, cid, targets);
      }
    });

    if (gateEv) this.ctx.emit('board/updated', { event: store.getEvent(task.id, proposalSeq)! });
    for (const s of approvedSeats) await this.provisionSeat(task.id, s.id);
    const finalSeats = approvedSeats.map((s) => store.getSeat(task.id, s.id)!);
    if (store.getTask(task.id)?.status === 'archived') return { seats: finalSeats };
    for (const s of finalSeats) await this.joinWorkspaceRoster(s);
    this.fillFromRoster(task.id);
    if (store.getTask(task.id)?.status === 'archived') return { seats: finalSeats.map((s) => store.getSeat(task.id, s.id)!) };

    const active = finalSeats.filter((s) => s.lifecycle === 'active').map((s) => `@${s.handle}`);
    const failed = finalSeats.filter((s) => s.lifecycle === 'failed_provisioning').map((s) => `@${s.handle}`);
    const body = `${actorLabel}已批准招聘计划 #${proposalSeq}。${active.length ? `已激活 ${active.join('、')}。` : ''}${failed.length ? `岗位初始化失败：${failed.join('、')}。` : ''}`;
    let approvedEv!: BoardEvent;
    store.tx(() => {
      approvedEv = store.appendEvent({
        taskId: task.id, kind: 'system', from: { kind: 'kernel' }, body, refs: [proposalSeq],
        payload: { type: 'staffing_decision', proposalSeq, decision: 'approve', seatIds: finalSeats.map((s) => s.id) }, createdAt: this.ctx.now(),
      });
      store.insertDelivery(task.id, approvedEv.seq, task.leadSeatId, 'lead');
    });
    this.ctx.emit('board/appended', { event: store.getEvent(task.id, approvedEv.seq)! });
    this.ctx.drainQueue();
    return { seats: finalSeats };
  }

  private async provisionSeat(taskId: TaskId, seatId: SeatId): Promise<Seat> {
    const { store } = this.ctx;
    const current = () => { const s = store.getSeat(taskId, seatId); if (!s) throw new KernelError('not_found', `seat ${seatId} not found`); return s; };
    const seat = current();
    if (seat.lifecycle !== 'approved') return seat;
    const archived = () => store.getTask(taskId)?.status === 'archived';
    const keepInactive = () => {
      if (current().lifecycle === 'dismissed') return current();
      store.updateSeat(taskId, seatId, { lifecycle: 'approved', statusReason: '任务已归档，岗位未激活' });
      const s = current(); this.ctx.emit('seat/updated', { seat: s }); return s;
    };
    if (archived()) return keepInactive();
    store.updateSeat(taskId, seatId, { lifecycle: 'provisioning', statusReason: null });
    this.ctx.emit('seat/updated', { seat: current() });

    try {
      if (seat.access === 'write') {
        const prevInt = store.worktree(taskId, null);
        const seatWt = await this.deps.wtFlow.track(taskId, () => this.ctx.worktrees.createSeatWorktree(taskId, seat));
        if (current().lifecycle !== 'provisioning') return this.abandonProvisioning(taskId, seatId);
        if (archived()) return keepInactive();
        const curInt = store.worktree(taskId, null);
        if (!prevInt && curInt) { this.ctx.emit('worktree/updated', { worktree: curInt }); this.ctx.emit('task/updated', { task: store.getTask(taskId)! }); }
        if (seatWt) this.ctx.emit('worktree/updated', { worktree: seatWt });
      }
      store.updateSeat(taskId, seatId, { lifecycle: 'active', statusReason: null });
      const active = current(); this.ctx.emit('seat/updated', { seat: active }); return active;
    } catch (err) {
      if (current().lifecycle !== 'provisioning') return this.abandonProvisioning(taskId, seatId);
      if (archived()) return keepInactive();
      const reason = err instanceof Error ? err.message : String(err);
      store.updateSeat(taskId, seatId, { lifecycle: 'failed_provisioning', statusReason: reason });
      const failed = current();
      this.ctx.emit('seat/updated', { seat: failed });
      this.ctx.emit('kernel/notice', { level: 'error', message: `岗位 @${seat.handle} 初始化失败：${reason}`, taskId });
      return failed;
    }
  }

  private async abandonProvisioning(taskId: TaskId, seatId: SeatId): Promise<Seat> {
    await this.ctx.worktrees.removeSeatWorktree(taskId, seatId, { discardUnmergedWork: false }).catch(() => false);
    const wt = this.ctx.store.worktrees(taskId).find((w) => w.seatId === seatId) ?? null;
    if (wt) this.ctx.emit('worktree/updated', { worktree: wt });
    return this.ctx.store.getSeat(taskId, seatId)!;
  }

  requestStaff(taskId: TaskId, fromSeat: Seat, args: Record<string, unknown>): { seq: BoardSeq } {
    const { store } = this.ctx;
    const task = store.getTask(taskId)!;
    const reason = String(args.reason ?? '').trim();
    if (!reason) throw new KernelError('bad_request', 'reason is required');
    const suggestedRole = typeof args.suggestedRole === 'string' ? args.suggestedRole.trim() : '';
    this.deps.turns.flushSegment(taskId, fromSeat.id);
    const ev = store.tx(() => {
      const e = store.appendEvent({
        taskId, kind: 'system', from: { kind: 'seat', seatId: fromSeat.id }, fromSnapshot: fromSnapshotOf(fromSeat),
        body: `增援请求${suggestedRole ? `（建议岗位：${suggestedRole}）` : ''}：${reason}`,
        payload: { type: 'request_staff', reason, suggestedRole: suggestedRole || null }, createdAt: this.ctx.now(),
      });
      store.insertDelivery(taskId, e.seq, task.leadSeatId, 'lead');
      return store.getEvent(taskId, e.seq)!;
    });
    this.ctx.emit('board/appended', { event: ev });
    this.ctx.drainQueue();
    return { seq: ev.seq };
  }

  idleRosterSeatIds(task: Task): SeatId[] {
    return this.ctx.store.listSeats(task.id)
      .filter((seat) => this.idleRosterSeatReason(task, seat) === null)
      .map((seat) => seat.id);
  }

  private idleRosterSeatReason(task: Task | null, seat: Seat): string | null {
    const { store } = this.ctx;
    const { taskId, id } = seat;
    if (!task?.projectDir || task.status === 'archived') return '当前任务无可清理的工作区花名册';
    if (seat.role !== 'member' || seat.lifecycle !== 'active') return '岗位不是在岗成员';
    const origin = store.rosterOrigin(taskId, id);
    if (!origin || origin === id) return '岗位并非来自其他任务的花名册副本';
    if (seat.runtime !== 'idle' || this.deps.turns.has(id) || this.deps.isAssigning(id)
        || this.deps.sessions.hasActiveContextAction(id)) return '岗位正在处理工作';
    if (seat.currentSessionId || store.sessionsOfSeat(taskId, id).length) return '岗位已建立过会话';
    if (seat.worktree || store.worktree(taskId, id)) return '岗位已有工作树';
    if (seat.checks.length || store.checkersOf(taskId, id).length || store.verdictsByChecker(taskId, id).length
        || store.assignmentsOf(taskId).some((a) => a.seatId === id || a.checkerSeatIds.includes(id))) return '岗位已有派活或审查关系';
    if (store.listQueued(taskId).some((q) => q.seatId === id)) return '岗位有排队消息';
    if (store.deliveriesFor(taskId, id, ['pending', 'delivered']).length) return '岗位有待投递消息';
    if (store.pendingApprovals(taskId).some((a) => a.seatId === id)) return '岗位有待批审批';
    const onBoard = store.kernelDb.get(
      `SELECT 1 FROM board_events e WHERE e.task_id = ? AND (
        e.from_seat_id = ?
        OR EXISTS (SELECT 1 FROM deliveries d WHERE d.task_id = e.task_id AND d.seq = e.seq AND d.seat_id = ?)
        OR EXISTS (SELECT 1 FROM board_mentions m WHERE m.task_id = e.task_id AND m.seq = e.seq AND m.seat_id = ?)
        OR EXISTS (SELECT 1 FROM json_tree(e.payload_json) j WHERE j.value = ?)
      ) LIMIT 1`,
      taskId, id, id, id, id,
    );
    return onBoard ? '岗位已参与任务看板' : null;
  }

  async clearIdleRoster(taskId: TaskId, seatIds: SeatId[]): Promise<ClearIdleRosterResult> {
    const { store } = this.ctx;
    if (!store.getTask(taskId)) throw new KernelError('not_found', `task ${taskId} not found`);
    if (!Array.isArray(seatIds) || !seatIds.every((id) => typeof id === 'string' && id.length > 0)) {
      throw new KernelError('bad_request', '请提供有效的岗位 ID 列表');
    }
    const result: ClearIdleRosterResult = { removed: [], skipped: [] };
    for (const seatId of new Set(seatIds)) {
      const seat = store.getSeat(taskId, seatId);
      try {
        result.removed.push(await this.dismissSeat(taskId, seatId, false, {
          cascadeWorkspaceRoster: false, requireIdleRoster: true,
        }));
      } catch (err) {
        if (!(err instanceof KernelError)) throw err;
        result.skipped.push({ seatId, handle: seat?.handle ?? seatId, reason: err.message });
      }
    }
    return result;
  }

  async dismissSeat(
    taskId: TaskId, seatId: SeatId, discardUnmergedWork: boolean, { cascadeWorkspaceRoster = true, preserveWorkspaceRoster = false, requireIdleRoster = false } = {},
  ): Promise<Seat> {
    const { store } = this.ctx;
    const seat = store.getSeat(taskId, seatId);
    if (!seat) throw new KernelError('not_found', `seat ${seatId} not found in task ${taskId}`);
    if (seat.role === 'lead') throw new KernelError('bad_request', 'cannot dismiss the lead seat');
    if (seat.lifecycle === 'dismissed' && !requireIdleRoster) return seat;
    const task = store.getTask(taskId);
    if (task?.status === 'archived') throw new KernelError('conflict', '任务已归档（只读），不能解雇岗位');
    const run = async (): Promise<Seat> => {
      const cur = store.getSeat(taskId, seatId)!;
      if (requireIdleRoster) {
        const assertIdle = () => {
          const reason = this.idleRosterSeatReason(store.getTask(taskId), store.getSeat(taskId, seatId)!);
          if (reason) throw new KernelError('conflict', reason);
        };
        assertIdle();
        await this.deps.closeTerminals(taskId, seatId);
        // Messages and assignments can arrive while terminal closure is pending.
        assertIdle();
        return this.markDismissed(taskId, seatId, IDLE_ROSTER_CLEARED);
      }
      if (cur.lifecycle === 'dismissed') return cur;
      if (store.getTask(taskId)?.status === 'archived') throw new KernelError('conflict', '任务已归档（只读），不能解雇岗位');
      const updated = await this.retireSeat(cur, discardUnmergedWork);
      if (!preserveWorkspaceRoster) await this.leaveWorkspaceRoster(cur, cascadeWorkspaceRoster);
      return updated;
    };
    const updated = task?.projectDir && seat.role === 'member' ? await this.withRosterLock(task.projectDir, seat.handle, run) : await run();
    this.ctx.drainQueue();
    return updated;
  }

  async mcpDismiss(taskId: TaskId, args: Record<string, unknown>): Promise<Seat> {
    return this.dismissSeat(taskId, this.ctx.resolveTargetSeat(taskId, String(args.seatHandle ?? '')).id, args.discardUnmergedWork === true);
  }

  async renameSeat(taskId: TaskId, seatId: SeatId, rawHandle: string): Promise<{ seat: Seat; migratedExperiences: number; renamedSeatIds: SeatId[] }> {
    const { store } = this.ctx;
    const task = store.getTask(taskId);
    if (!task) throw new KernelError('not_found', `task ${taskId} not found`);
    if (task.status === 'archived') throw new KernelError('conflict', '任务已归档（只读），不能重命名岗位');
    const seat = store.getSeat(taskId, seatId);
    if (!seat) throw new KernelError('not_found', `seat ${seatId} not found in task ${taskId}`);
    if (seat.lifecycle === 'dismissed') throw new KernelError('conflict', '已解雇岗位不能重命名');

    const newHandle = String(rawHandle ?? '').trim();
    if (!newHandle) throw new KernelError('bad_request', '岗位名不能为空');
    if (newHandle.length > 40) throw new KernelError('bad_request', '岗位名不能超过 40 个字符');
    if (/[\r\n\t\0]/.test(newHandle)) throw new KernelError('bad_request', '岗位名不能包含换行或控制字符');
    if (newHandle.startsWith('@')) throw new KernelError('bad_request', '岗位名无需以 @ 开头');
    if (newHandle === seat.handle) return { seat, migratedExperiences: 0, renamedSeatIds: [] };

    const execute = async () => {
      const curTask = store.getTask(taskId);
      if (!curTask || curTask.status === 'archived') throw new KernelError('conflict', '任务已归档（只读），不能重命名岗位');
      const curSeat = store.getSeat(taskId, seatId);
      if (!curSeat || curSeat.lifecycle === 'dismissed') throw new KernelError('conflict', '已解雇岗位不能重命名');
      if (curSeat.handle === newHandle) return { seat: curSeat, migratedExperiences: 0, renamedSeatIds: [] as SeatId[] };

      const oldHandle = curSeat.handle;
      if (store.seatByHandle(taskId, newHandle)) throw new KernelError('conflict', `本任务已存在岗位 @${newHandle}，请换一个名称`);
      const projectDir = curTask.projectDir;
      const isWsMember = Boolean(projectDir && curSeat.role === 'member');
      let targets: Seat[] = [curSeat];
      if (isWsMember && projectDir) {
        if (this.hiringClaims.has(rosterKey(projectDir, newHandle))) throw new KernelError('conflict', `工作区正在审批同名岗位 @${newHandle}，请稍后再试或换一个名称`);
        if (store.workspaceMembers(projectDir).some((m) => m.handle === newHandle)) throw new KernelError('conflict', `工作区已有岗位 @${newHandle}，请换一个名称`);
        if (store.liveSeatsByWorkspaceHandle(projectDir, newHandle).length > 0) throw new KernelError('conflict', `工作区其他会话已存在岗位 @${newHandle}，请换一个名称`);
        const byId = new Map<SeatId, Seat>([[curSeat.id, curSeat]]);
        for (const s of store.liveSeatsByWorkspaceHandle(projectDir, oldHandle)) byId.set(s.id, s);
        targets = [...byId.values()];
      }

      const now = this.ctx.now();
      const normDir = projectDir ? normalizeProjectDir(projectDir) : null;
      let migratedExperiences = 0;
      let boardEv!: BoardEvent;
      store.tx(() => {
        for (const t of targets) store.updateSeat(t.taskId, t.id, { handle: newHandle });
        if (isWsMember && projectDir) store.renameWorkspaceMember(projectDir, oldHandle, newHandle, now);
        if (normDir) {
          migratedExperiences = store.experience.migrateSeatHandle(normDir, oldHandle, newHandle, now);
          if (migratedExperiences > 0) store.experience.bumpMirrorDirtyGen(normDir);
        }
        const expNote = migratedExperiences > 0 ? `（已自动迁移 ${migratedExperiences} 条岗位项目经验）` : '';
        boardEv = store.appendEvent({
          taskId, kind: 'system', from: { kind: 'kernel' }, body: `岗位已原位更名：@${oldHandle} → @${newHandle}${expNote}`,
          payload: { type: 'seat_renamed', seatId: curSeat.id, oldHandle, newHandle, migratedExperiences, renamedSeatIds: targets.map((s) => s.id) },
          createdAt: now,
        });
        store.touchTask(taskId, now);
      });

      const affected = new Set<TaskId>([taskId]);
      for (const t of targets) {
        affected.add(t.taskId);
        const f = store.getSeat(t.taskId, t.id); if (f) this.ctx.emit('seat/updated', { seat: f });
      }
      for (const tid of affected) { const f = store.getTask(tid); if (f) this.ctx.emit('task/updated', { task: f }); }
      this.ctx.emit('board/appended', { event: store.getEvent(taskId, boardEv.seq)! });
      if (normDir && migratedExperiences > 0) this.deps.afterExperienceMigration(normDir, newHandle, taskId);
      return { seat: store.getSeat(taskId, seatId)!, migratedExperiences, renamedSeatIds: targets.map((s) => s.id) };
    };

    if (task.projectDir && seat.role === 'member') {
      const [first, second] = seat.handle < newHandle ? [seat.handle, newHandle] : [newHandle, seat.handle];
      return this.withRosterLock(task.projectDir, first, () => this.withRosterLock(task.projectDir!, second, execute));
    }
    return execute();
  }

  async mcpRenameSeat(taskId: TaskId, args: Record<string, unknown>) {
    return this.renameSeat(taskId, this.ctx.resolveTargetSeat(taskId, String(args.seatHandle ?? '')).id, String(args.newHandle ?? ''));
  }

  private async retireSeat(seat: Seat, discardUnmergedWork: boolean): Promise<Seat> {
    await this.deps.closeTerminals(seat.taskId, seat.id);
    if (seat.worktree) {
      await this.ctx.worktrees.removeSeatWorktree(seat.taskId, seat.id, { discardUnmergedWork });
      const wt = this.ctx.store.worktreeByPath(seat.worktree.path);
      if (wt) this.ctx.emit('worktree/updated', { worktree: wt });
    }
    if (seat.currentSessionId) await this.deps.sessions.closeSession(seat.currentSessionId);
    if (this.ctx.store.getTask(seat.taskId)?.status === 'archived') throw new KernelError('conflict', '任务已归档（只读），岗位未解雇');
    return this.markDismissed(seat.taskId, seat.id);
  }

  private markDismissed(taskId: TaskId, seatId: SeatId, statusReason?: string): Seat {
    const { store } = this.ctx;
    void this.deps.cancelReviewChecks(taskId, seatId);
    this.deps.sessions.revokeSeatMcp(seatId);
    this.deps.turns.delete(seatId);
    const now = this.ctx.now();
    let relinked: SeatId[] = [];
    store.tx(() => {
      const pending = store.deliveriesFor(taskId, seatId, ['pending', 'delivered']).map((d) => d.seq);
      if (pending.length) store.setDeliveryState(taskId, seatId, pending, 'failed', now);
      relinked = store.clearChecksOf(taskId, seatId);
      store.updateSeat(taskId, seatId, { lifecycle: 'dismissed', runtime: 'idle', dismissedAt: now, statusReason });
    });
    const updated = store.getSeat(taskId, seatId)!;
    this.ctx.emit('seat/updated', { seat: updated });
    for (const id of relinked) this.ctx.emit('seat/updated', { seat: store.getSeat(taskId, id)! });
    return updated;
  }

  private rosterSeat(taskId: TaskId, m: WorkspaceMember, now: number): Seat {
    return makeSeat({ taskId, handle: m.handle, role: 'member', charter: { ...m.charter, deliverables: [] }, model: m.model, permission: m.permission, access: m.access, lifecycle: 'active', candidateId: m.candidateId, createdAt: now });
  }

  private withRosterLock<T>(projectDir: AbsPath, handle: string, fn: () => Promise<T>): Promise<T> {
    const key = rosterKey(projectDir, handle);
    const run = (this.rosterLocks.get(key) ?? Promise.resolve()).then(fn);
    const tail = run.then(() => undefined, () => undefined);
    this.rosterLocks.set(key, tail);
    void tail.then(() => { if (this.rosterLocks.get(key) === tail) this.rosterLocks.delete(key); });
    return run;
  }

  private approvedRow(seat: Seat): StaffingRow | null {
    const { store } = this.ctx;
    const seq = store.seatExt(seat.taskId, seat.id).proposalSeq;
    if (!seq || store.proposal(seat.taskId, seq as BoardSeq)?.status !== 'approved') return null;
    const payload = store.getEvent(seat.taskId, seq as BoardSeq)?.payload as { rows?: unknown } | null;
    const row = Array.isArray(payload?.rows) ? (payload.rows as StaffingRow[]).find((r) => r?.handle === seat.handle) : undefined;
    return row ? normalizeStaffingRow(row) : null;
  }

  private async joinWorkspaceRoster(hired: Seat): Promise<void> {
    const { store } = this.ctx;
    const projectDir = store.getTask(hired.taskId)?.projectDir;
    if (!projectDir || hired.role !== 'member') return;
    await this.withRosterLock(projectDir, hired.handle, async () => {
      const task = store.getTask(hired.taskId), seat = store.getSeat(hired.taskId, hired.id);
      if (!task || task.status === 'archived' || !seat || (seat.lifecycle !== 'active' && seat.lifecycle !== 'failed_provisioning')) return;
      const row = this.approvedRow(seat);
      if (!row) return;
      const now = this.ctx.now(), changed: Seat[] = [];
      store.tx(() => {
        store.upsertWorkspaceMember({
          projectDir, handle: seat.handle, charter: row.charter, model: row.model, permission: row.permission,
          access: row.access, candidateId: row.candidateId, checksHandles: row.checks.filter((h) => h !== seat.handle),
          sourceTaskId: seat.taskId, sourceSeatId: seat.id,
        }, now);
        store.setRosterOrigin(seat.taskId, seat.id, seat.id);
        const roster = store.workspaceMembers(projectDir);
        const member = roster.find((m) => m.handle === seat.handle)!;
        for (const other of store.liveWorkspaceTasks(projectDir)) {
          if (other.id !== seat.taskId && !store.seatByHandle(other.id, seat.handle)) changed.push(...this.insertRosterCopy(other.id, member, roster, now));
        }
      });
      for (const s of changed) this.ctx.emit('seat/updated', { seat: s });
    });
  }

  private insertRosterCopy(taskId: TaskId, member: WorkspaceMember, roster: WorkspaceMember[], now: number): Seat[] {
    const { store } = this.ctx;
    const cleared = store.kernelDb.get(
      "SELECT 1 FROM seats WHERE task_id = ? AND roster_origin_seat_id = ? AND lifecycle = 'dismissed' AND status_reason = ? LIMIT 1",
      taskId, member.sourceSeatId, IDLE_ROSTER_CLEARED,
    );
    if (cleared) return [];
    const copy = this.rosterSeat(taskId, member, now);
    store.insertSeat(copy);
    store.setRosterOrigin(taskId, copy.id, member.sourceSeatId);
    const idByHandle = new Map(store.listSeats(taskId).filter((s) => s.lifecycle !== 'dismissed').map((s) => [s.handle, s.id]));
    const checks = member.checksHandles.map((h) => idByHandle.get(h)).filter((id): id is SeatId => Boolean(id) && id !== copy.id);
    if (checks.length) store.addChecks(taskId, copy.id, checks);
    const touched: SeatId[] = [copy.id];
    for (const m of roster) {
      const cid = m.checksHandles.includes(member.handle) ? idByHandle.get(m.handle) : undefined;
      if (cid && cid !== copy.id) { store.addChecks(taskId, cid, [copy.id]); touched.push(cid); }
    }
    return touched.map((id) => store.getSeat(taskId, id)!);
  }

  private fillFromRoster(taskId: TaskId): void {
    const { store } = this.ctx;
    const task = store.getTask(taskId);
    if (!task?.projectDir || (task.status !== 'active' && task.status !== 'paused')) return;
    const roster = store.workspaceMembers(task.projectDir);
    const lead = store.getSeat(taskId, task.leadSeatId);
    const changed: Seat[] = [];
    store.tx(() => {
      for (const m of roster) {
        if (m.handle !== lead?.handle && !store.seatByHandle(taskId, m.handle)) changed.push(...this.insertRosterCopy(taskId, m, roster, this.ctx.now()));
      }
    });
    for (const s of changed) this.ctx.emit('seat/updated', { seat: s });
  }

  private seatBusyReason(seat: Seat): string | null {
    const { store } = this.ctx;
    if (seat.lifecycle === 'provisioning') return '正在初始化';
    if (this.deps.isAssigning(seat.id)) return '正在被派活';
    if (this.deps.turns.has(seat.id) || this.deps.sessions.hasActiveContextAction(seat.id) || seat.runtime !== 'idle') return '正在工作或有未恢复的回合';
    if (store.deliveriesFor(seat.taskId, seat.id, ['pending', 'delivered']).length > 0) return '有待投递的消息';
    if (store.listQueued(seat.taskId).some((q) => q.seatId === seat.id)) return '有排队中的消息';
    return null;
  }

  private async retireRosterCopy(taskId: TaskId, seatId: SeatId): Promise<string | null> {
    const { store } = this.ctx;
    const live = () => {
      const t = store.getTask(taskId), s = store.getSeat(taskId, seatId);
      return t && (t.status === 'active' || t.status === 'paused') && s && s.lifecycle !== 'dismissed' && s.lifecycle !== 'proposed' ? s : null;
    };
    let copy = live();
    if (!copy) return null;
    const busy = this.seatBusyReason(copy);
    if (busy) return busy;
    if (copy.worktree) {
      const wtPath = copy.worktree.path;
      this.retiring.add(seatId);
      let kept: string | null = null;
      try {
        try { await this.ctx.worktrees.removeSeatWorktree(taskId, seatId, { discardUnmergedWork: false }); }
        catch (err) { kept = `工作树有未合入的改动（${err instanceof Error ? err.message : String(err)}）`; return kept; }
        finally { const wt = store.worktreeByPath(wtPath); if (wt) this.ctx.emit('worktree/updated', { worktree: wt }); }
        copy = live();
        if (!copy) return null;
        kept = this.seatBusyReason(copy);
        if (kept) {
          if (copy.currentSessionId) await this.deps.sessions.dropSeatSession(copy);
          else this.ctx.emit('seat/updated', { seat: copy });
          return kept;
        }
      } finally { this.retiring.delete(seatId); if (kept) this.ctx.drainQueue(); }
    }
    const sid = copy.currentSessionId;
    this.markDismissed(taskId, seatId);
    if (sid) await this.deps.sessions.closeSession(sid);
    return null;
  }

  private async leaveWorkspaceRoster(seat: Seat, cascade: boolean): Promise<void> {
    const { store } = this.ctx;
    const task = store.getTask(seat.taskId);
    if (!task?.projectDir || task.status === 'archived' || seat.role !== 'member' || seat.lifecycle === 'proposed') return;
    const projectDir = task.projectDir;
    const member = store.workspaceMembers(projectDir).find((m) => m.handle === seat.handle);
    if (!member) return;
    if (!cascade) {
      if (member.sourceTaskId === seat.taskId && member.sourceSeatId === seat.id) {
        store.tx(() => store.removeWorkspaceMember(projectDir, seat.handle, this.ctx.now()));
      }
      return;
    }
    const sameGen = (s: Seat) => { const o = store.rosterOrigin(s.taskId, s.id); return o === null || o === member.sourceSeatId; };
    if (!sameGen(seat)) {
      if (store.getTask(seat.taskId)?.status !== 'archived' && !store.seatByHandle(seat.taskId, seat.handle)) {
        this.fillFromRoster(seat.taskId);
        this.ctx.emit('board/appended', { event: store.appendEvent({ taskId: seat.taskId, kind: 'system', from: { kind: 'kernel' }, body: `已解雇本会话中旧的 @${seat.handle}；工作区当前的 @${seat.handle} 已同步到本会话。`, createdAt: this.ctx.now() }) });
      }
      return;
    }
    store.tx(() => store.removeWorkspaceMember(projectDir, seat.handle, this.ctx.now()));
    const targets = store.liveWorkspaceTasks(projectDir).filter((t) => t.id !== seat.taskId)
      .map((t) => store.seatByHandle(t.id, seat.handle))
      .filter((s): s is Seat => s !== null && s.role === 'member' && s.lifecycle !== 'proposed' && sameGen(s));
    const kept: { taskId: TaskId; reason: string }[] = [];
    for (const copy of targets) { const r = await this.retireRosterCopy(copy.taskId, copy.id); if (r) kept.push({ taskId: copy.taskId, reason: r }); }
    const titled: string[] = [];
    for (const k of kept) {
      const t = store.getTask(k.taskId);
      if (!t) continue;
      titled.push(`「${t.title}」（${k.reason}）`);
      if (t.status === 'archived') continue;
      this.ctx.emit('board/appended', { event: store.appendEvent({ taskId: k.taskId, kind: 'system', from: { kind: 'kernel' }, body: `@${seat.handle} 已在会话「${task.title}」中被解雇并移出工作区岗位名单；本会话的 @${seat.handle} ${k.reason}，暂未同步解雇，收尾后可手动解雇。`, createdAt: this.ctx.now() }) });
    }
    if (titled.length) this.ctx.emit('kernel/notice', { level: 'warn', message: `@${seat.handle} 已移出工作区岗位名单，以下会话中的 @${seat.handle} 未同步解雇：${titled.join('；')}。`, taskId: seat.taskId });
  }

  async retrySeat(taskId: TaskId, seatId: SeatId): Promise<{ seat: Seat; requeued: BoardSeq[] }> {
    const { store } = this.ctx;
    let seat = store.getSeat(taskId, seatId);
    if (!seat) throw new KernelError('not_found', `seat ${seatId} not found in task ${taskId}`);
    const task = store.getTask(taskId)!;
    if (task.status === 'archived' || task.status === 'completed') throw new KernelError('conflict', `任务已${task.status === 'archived' ? '归档' : '完成'}，无法重试岗位`);
    if (this.deps.turns.has(seatId)) throw new KernelError('conflict', `岗位 @${seat.handle} 仍有回合在运行`);
    const reprovision = seat.lifecycle === 'failed_provisioning';
    if (reprovision) {
      store.updateSeat(taskId, seatId, { lifecycle: 'active', runtime: 'idle', statusReason: null });
      seat = await this.deps.wtFlow.ensureSeatWorktree(taskId, seatId);
    }
    if (seat.lifecycle !== 'active') throw new KernelError('conflict', `岗位 @${seat.handle} 当前不在岗（${seat.lifecycle}），无法重试`);
    if (!reprovision && !RECOVERABLE_RUNTIMES.has(seat.runtime) && !(seat.runtime === 'idle' && stuckMailOfSeat(store, taskId, seatId).length > 0)) {
      throw new KernelError('conflict', `岗位 @${seat.handle} 当前状态为 ${seat.runtime}，没有需要重试的消息`);
    }
    const requeued = store.tx(() => {
      const r = requeueStuckMail(store, taskId, seatId, this.ctx.now());
      store.updateSeat(taskId, seatId, { runtime: 'idle', statusReason: null });
      return r;
    });
    this.ctx.emit('seat/updated', { seat: store.getSeat(taskId, seatId)! });
    this.deps.gates.resolveQuotaGatesOfSeat(taskId, seatId, 'superseded');
    this.ctx.drainQueue();
    return { seat: store.getSeat(taskId, seatId)!, requeued };
  }

  async reconcileOnStartup(): Promise<void> {
    const { store } = this.ctx;
    this.deps.sessions.reconcileDeadSessions(this.ctx.now());
    for (const task of store.listTasks(false)) {
      this.deps.gates.reconcileStale(task.id, (id) => this.deps.reconcileEscalations(id));
      if ((task.status !== 'active' && task.status !== 'paused') || !task.projectDir || !task.projectId) continue;
      if (!store.taskExt(task.id).nonGit || !store.project(task.projectId)?.repoHash) continue;
      const probe = await this.ctx.worktrees.inspectProject(task.projectDir).catch(() => null);
      if (!probe?.isGit || !probe.repoRoot || probe.dirty) continue;
      const healed: Seat[] = [];
      store.tx(() => {
        store.updateTaskExt(task.id, { nonGit: false, repoRoot: probe.repoRoot, targetBranch: probe.targetBranch ?? 'HEAD', mainDirtyAtStart: false });
        store.clearNonGitWriter(task.id);
        for (const s of store.listSeats(task.id)) {
          if (s.lifecycle === 'failed_provisioning' && ((s.statusReason ?? '').includes('不是 Git 仓库') || (s.statusReason ?? '').includes('历史单写岗锁模式'))) {
            store.updateSeat(task.id, s.id, { lifecycle: 'active', runtime: 'idle', statusReason: null });
            healed.push(store.getSeat(task.id, s.id)!);
          }
        }
      });
      for (const s of healed) this.ctx.emit('seat/updated', { seat: s });
    }
  }

  listTalent(): TalentCandidate[] { return this.deps.roster.syncFromFile(); }
}

function normalizeStaffingRow(r: StaffingRow): StaffingRow {
  const arr = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
  return {
    handle: String(r.handle ?? '').trim(),
    charter: { ...emptyCharter(), ...(r.charter ?? {}), responsibility: String(r.charter?.responsibility ?? '').trim(), deliverables: arr(r.charter?.deliverables), ownedPaths: arr(r.charter?.ownedPaths), forbidden: arr(r.charter?.forbidden), autoApproveCommands: arr(r.charter?.autoApproveCommands) },
    model: { backend: r.model.backend, modelId: String(r.model.modelId ?? '').trim(), effort: r.model.effort ?? null },
    permission: r.permission, access: r.access === 'write' ? 'write' : 'read', checks: arr(r.checks), candidateId: r.candidateId ?? null,
  };
}
