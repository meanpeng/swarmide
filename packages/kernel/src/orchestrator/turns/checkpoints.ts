import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  DECISION_GATE_KINDS,
  type AbsPath, type Assignment, type BoardRecord, type BoardSeq, type CheckpointPhase, type CommandParams,
  type Seat, type SeatId, type TaskCheckpointRollbackImpact, type TaskId, type TurnCheckpointTarget, type WorktreeInfo,
} from '@swarmide/shared';
import type { Store } from '../../db/store';
import type { StoredTurnMessage } from '../../util/turn-message';
import { KernelError } from '../../errors';
import { newId } from '../../util/ids';
import { checkpointRef, readCheckpoint, readCheckpointBaseline, type GitCheckpoint } from '../../worktree/checkpoints';
import { gitExec, gitOrThrow } from '../../worktree/git';
import type { TaskWorktreeRestore } from '../../worktree/manager';
import { hashWorkingTreeFile } from '../../worktree/workspace';
import {
  emitSeat, emitTask, requireTask, supersededGatePayload,
  type ActiveTurnState, type OrchestratorContext, type SnapshotRef, type StoredCheckpointMarker, type TaskCheckpoint,
} from '../context';

export type { StoredCheckpointMarker };

export interface CheckpointForkOrigin {
  type: 'checkpoint_fork';
  sourceTaskId: TaskId;
  sourceTurnSeq: BoardSeq;
  seatId: SeatId;
  phase: CheckpointPhase;
  contextBeforeSeq: number;
  isolatedWorktree?: boolean;
}

interface CheckpointRollbackReceipt {
  type: 'checkpoint_rollback';
  seatId: SeatId;
  contextBeforeSeq: BoardSeq;
  recoveryRef: string | null;
  seatIds?: SeatId[];
  recoveryRefs?: Array<{ seatId: SeatId | null; ref: string }>;
  dismissalFailures?: SeatId[];
}

const MERGED_MESSAGE = '任务在该检查点后已合入目标分支，请保留改动回退，或从此回合分叉';
const INCOMPLETE_MESSAGE = '部分工作树没有可用的历史快照，请保留改动回退，或从此回合分叉';

const HISTORY_LENGTH = 12;

async function digestWorktreeState(wtPath: AbsPath): Promise<string> {
  if (!fs.existsSync(wtPath)) return 'missing';
  const [headRes, statusRes, unmergedRes] = await Promise.all([
    gitExec(wtPath, ['rev-parse', '--verify', '--quiet', 'HEAD']),
    gitExec(wtPath, ['status', '--porcelain=v1', '-uall', '-z']),
    gitExec(wtPath, ['ls-files', '-u', '-z']),
  ]);
  const head = headRes.code === 0 ? headRes.stdout.trim() : 'no-head';
  const indexRes = head !== 'no-head'
    ? await gitExec(wtPath, ['diff', '--cached', '--raw', '-z', '--no-abbrev'])
    : await gitExec(wtPath, ['ls-files', '--stage', '-z']);
  const rawStatus = statusRes.code === 0 ? statusRes.stdout : null;
  const rawIndex = indexRes.code === 0 ? indexRes.stdout : null;
  const rawUnmerged = unmergedRes.code === 0 ? unmergedRes.stdout : null;
  if (rawStatus === null || rawIndex === null || rawUnmerged === null) {
    throw new KernelError('conflict', '无法读取工作树 Git 状态，已中止操作以避免覆盖未确认改动');
  }
  const tokens = rawStatus.split('\0').filter(Boolean);
  const fileDigests: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i]!;
    if (entry.length < 4) continue;
    const [x, y] = [entry[0]!, entry[1]!];
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') i++;
    const rel = entry.slice(3);
    fileDigests.push(`${rel}:${hashWorkingTreeFile(path.join(wtPath, rel))}`);
  }
  return crypto.createHash('sha256')
    .update(JSON.stringify([head, rawStatus, rawIndex, rawUnmerged, fileDigests]))
    .digest('hex')
    .slice(0, 32);
}

export class TurnCheckpoints {
  private readonly starting = new WeakMap<ActiveTurnState, Promise<void>>();

  constructor(private readonly ctx: OrchestratorContext) {}

  private ownedWorktree(seat: Seat) {
    const { store } = this.ctx;
    const wt = store.runtime.worktree(seat.taskId, seat.id);
    if (wt || seat.role !== 'lead') return wt;
    return forkOrigin(store, seat.taskId) ? store.runtime.worktree(seat.taskId, null) : null;
  }

  captureBefore(turn: ActiveTurnState, seat: Seat): Promise<void> | undefined {
    if (seat.role !== 'lead') {
      const wt = this.ownedWorktree(seat);
      if (seat.access !== 'write' || !wt || this.ctx.store.runtime.getSession(turn.sessionId)?.cwd !== wt.path) return;
    }
    turn.checkpoint = {
      key: turn.kernelTurnId, scope: seat.role === 'lead' ? 'task' : 'seat',
      contextBeforeSeq: Math.min(...turn.triggerSeqs) as BoardSeq, before: false, after: false,
    };
    const pending = this.capture(turn, seat, 'before');
    if (!pending) return;
    const saved = pending.finally(() => this.starting.delete(turn));
    this.starting.set(turn, saved);
    return saved;
  }

  captureAfter(turn: ActiveTurnState, seat: Seat): Promise<void> | undefined {
    if (!turn.checkpoint) return;
    const starting = this.starting.get(turn);
    return starting ? starting.then(() => this.capture(turn, seat, 'after')) : this.capture(turn, seat, 'after');
  }

  private capture(turn: ActiveTurnState, seat: Seat, phase: CheckpointPhase): Promise<void> | undefined {
    const marker = turn.checkpoint!;
    if (marker.scope === 'task') return this.captureTask(turn, seat, phase);
    const projectDir = this.ctx.store.tasks.getTask(turn.taskId)?.projectDir;
    const wt = this.ownedWorktree(seat);
    if (!wt || !projectDir) return;
    const ref = checkpointRef(turn.taskId, seat.id, turn.kernelTurnId, phase);
    return this.ctx.worktrees.captureTurnCheckpoint(wt, projectDir, ref)
      .then(() => { marker[phase] = true; }, () => this.warnCapture(seat, phase));
  }

  private warnCapture(seat: Seat, phase: CheckpointPhase) {
    this.ctx.emit('kernel/notice', {
      taskId: seat.taskId, level: 'warn',
      message: `@${seat.handle} 的回合${phase === 'before' ? '开始' : '结束'}检查点保存失败，请检查工作树的 Git 状态。`,
    });
  }

  private captureTask(turn: ActiveTurnState, lead: Seat, phase: CheckpointPhase): Promise<void> | undefined {
    const { store, worktrees } = this.ctx;
    const { taskId, kernelTurnId } = turn;
    const marker = turn.checkpoint!;
    const active = store.tasks.listSeats(taskId).filter((seat) => seat.lifecycle === 'active');
    const integration = store.runtime.worktree(taskId, null);
    const projectDir = store.tasks.getTask(taskId)?.projectDir;
    const snapshot: TaskCheckpoint = {
      boardSeq: store.board.headSeq(taskId) ?? 0,
      activeSeatIds: active.map((seat) => seat.id),
      queueIds: store.board.listQueued(taskId).map((item) => item.id),
      assignments: store.workflow.assignmentsOf(taskId).map(({ id, updatedAt, state, deliverySha, reviewRound }) =>
        ({ id, updatedAt, state, deliverySha, reviewRound })),
      repo: integration?.repoRoot ?? store.tasks.taskExt(taskId).repoRoot,
      integration: null, baseline: null, members: {}, incomplete: false,
    };
    const publish = () => {
      if (snapshot.incomplete) this.warnCapture(lead, phase);
      (marker.taskSnapshots ??= {})[phase] = snapshot;
      marker[phase] = true;
    };
    // Keep dialogue-only checkpoints synchronous, including session accounting at turn end.
    if (!projectDir || (!snapshot.repo && !fs.existsSync(path.join(projectDir, '.git')))) {
      publish();
      return;
    }

    const save = async () => {
      const ref = checkpointRef(taskId, lead.id, kernelTurnId, phase);
      const capture = async (wt: WorktreeInfo, snapshotRef: string): Promise<SnapshotRef | null> => {
        try {
          await worktrees.captureTurnCheckpoint(wt, projectDir, snapshotRef);
          return { ref: snapshotRef, baseSha: wt.baseSha, state: wt.state };
        } catch {
          if (wt.seatId === null || store.tasks.getSeat(taskId, wt.seatId)?.lifecycle === 'active') snapshot.incomplete = true;
          return null;
        }
      };
      // Read HEAD without capturing any of the user's project files or index.
      if (!snapshot.repo) snapshot.repo = (await worktrees.inspectProject(projectDir)).repoRoot;
      if (integration) {
        snapshot.integration = await capture(integration, ref);
      } else if (snapshot.repo) {
        const head = await gitExec(snapshot.repo, ['rev-parse', '--verify', '--quiet', 'HEAD']);
        if (head.code === 0) {
          const sha = head.stdout.trim();
          await gitOrThrow(snapshot.repo, ['update-ref', ref, sha, '']);
          snapshot.baseline = { head: sha, ref };
        }
      }
      await Promise.all(active.filter((seat) => seat.role === 'member' && seat.access === 'write' && seat.worktree)
        .map(async ({ id, worktree }) => {
          const saved = await capture(worktree!, checkpointRef(taskId, lead.id, kernelTurnId, `${phase}-${id}`));
          if (saved) snapshot.members[id] = saved;
        }));
    };
    return save().catch(() => { snapshot.incomplete = true; }).then(publish);
  }

  private locate(target: TurnCheckpointTarget) {
    const { taskId, turnSeq } = target;
    const { store } = this.ctx;
    if (!Number.isSafeInteger(turnSeq) || turnSeq < 1) throw new KernelError('bad_request', '请选择有效的回合');
    const task = requireTask(store, taskId, '任务不存在');
    const event = store.board.getEvent(taskId, turnSeq);
    const marker = (event?.payload as (StoredTurnMessage & { checkpoint?: StoredCheckpointMarker }) | null)?.checkpoint;
    if (event?.kind !== 'agent_message' || event.from.kind !== 'seat' || !marker || !/^kt_[\w-]+$/.test(marker.key)) {
      throw new KernelError('not_found', '此回合没有检查点');
    }
    const repo = store.tasks.taskExt(taskId).repoRoot;
    const seatId = event.from.seatId;
    return { task, event, marker, repo, seatId, projectDir: task.projectDir, ref: (phase: CheckpointPhase) => checkpointRef(taskId, seatId, marker.key, phase) };
  }

  private async computeStateToken(target: TurnCheckpointTarget): Promise<string> {
    const { task, marker, repo, seatId } = this.locate(target);
    const { store } = this.ctx;
    if (marker.scope === 'task') {
      const seats = store.tasks.listSeats(task.id).filter((s) => s.lifecycle === 'active').sort((a, b) => a.id.localeCompare(b.id));
      const integration = store.runtime.worktree(task.id, null);
      const integrationDigest = integration
        ? [integration.path, integration.state, await digestWorktreeState(integration.path)]
        : repo && fs.existsSync(repo)
          ? ['repo-head', (await gitExec(repo, ['rev-parse', '--verify', '--quiet', 'HEAD'])).stdout.trim()]
          : null;
      const memberDigests = await Promise.all(
        seats.filter((s) => s.role === 'member' && s.worktree).map(async (s) => [
          s.id, s.worktree!.state, await digestWorktreeState(s.worktree!.path),
        ]),
      );
      const mergeSeq = store.board.lastSystemEvent(task.id, 'merge_applied')?.seq ?? null;
      const raw = JSON.stringify(['task', task.status, mergeSeq, seats.map((s) => s.id), integrationDigest, memberDigests]);
      return `cp_${crypto.createHash('sha256').update(raw).digest('hex').slice(0, 32)}`;
    }
    const seat = store.tasks.getSeat(task.id, seatId);
    const wt = seat ? this.ownedWorktree(seat) : null;
    const wtDigest = wt ? [wt.path, wt.state, await digestWorktreeState(wt.path)] : 'no-worktree';
    const raw = JSON.stringify(['seat', task.status, seat?.lifecycle ?? 'missing', wtDigest]);
    return `cp_${crypto.createHash('sha256').update(raw).digest('hex').slice(0, 32)}`;
  }

  private async assertStateTokenMatches(target: TurnCheckpointTarget, expectedStateToken: string | undefined): Promise<void> {
    if (expectedStateToken === undefined) return;
    const actualStateToken = await this.computeStateToken(target);
    if (actualStateToken !== expectedStateToken) {
      throw new KernelError('conflict', '当前工作树状态已变化，请刷新检查点信息后重新确认回退', {
        expectedStateToken, actualStateToken,
      });
    }
  }

  async get(target: TurnCheckpointTarget) {
    const { seatId, marker, task, repo, ref } = this.locate(target);
    const stateToken = await this.computeStateToken(target);
    if (marker.scope === 'task') {
      const before = marker.taskSnapshots?.before;
      const after = marker.taskSnapshots?.after;
      return {
        ...target, seatId, scope: 'task' as const, before: Boolean(before), after: Boolean(after), stateToken,
        ...(before ? { rollbackImpact: this.taskImpact(task.id, before) } : {}),
      };
    }
    const exists = async (phase: CheckpointPhase) => Boolean(repo && marker[phase]
      && (await gitExec(repo, ['show-ref', '--verify', '--quiet', ref(phase)])).code === 0);
    const [before, after] = await Promise.all([exists('before'), exists('after')]);
    return { ...target, seatId, ...(marker.scope ? { scope: marker.scope } : {}), before, after, stateToken };
  }

  rollbackSeat(target: TurnCheckpointTarget): Seat {
    const { task, seatId } = this.locate(target);
    const seat = this.ctx.store.tasks.getSeat(task.id, seatId);
    if (task.status === 'archived' || seat?.lifecycle !== 'active') {
      throw new KernelError('conflict', '此回合所属的任务或成员已结束');
    }
    return seat;
  }

  isTaskCheckpoint(target: TurnCheckpointTarget): boolean {
    return this.locate(target).marker.scope === 'task';
  }

  private laterTaskHires(seats: Seat[], snapshot: TaskCheckpoint): Seat[] {
    const { store } = this.ctx;
    const historical = new Set(snapshot.activeSeatIds);
    return seats.filter((seat) => {
      if (seat.role !== 'member' || historical.has(seat.id) || seat.lifecycle === 'dismissed') return false;
      const proposalSeq = store.tasks.seatExt(seat.taskId, seat.id).proposalSeq;
      return proposalSeq !== null
        && (seat.lifecycle !== 'proposed' || (proposalSeq ?? 0) > snapshot.boardSeq);
    });
  }

  private taskImpact(taskId: TaskId, snapshot: TaskCheckpoint): TaskCheckpointRollbackImpact {
    const { store } = this.ctx;
    const seats = store.tasks.listSeats(taskId);
    const active = seats.filter((seat) => seat.role === 'member' && seat.lifecycle === 'active');
    const retained = new Set(snapshot.activeSeatIds);
    const integration = store.runtime.worktree(taskId, null);
    const merge = store.board.lastSystemEvent(taskId, 'merge_applied');
    const mergedIntoTarget = merge ? merge.seq > snapshot.boardSeq : store.tasks.getTask(taskId)?.status === 'completed';
    const restoreMembers = active.filter((seat) => retained.has(seat.id) && seat.worktree
      && (snapshot.members[seat.id] || snapshot.baseline || snapshot.integration));
    const missing = snapshot.incomplete || (snapshot.integration && !integration)
      || active.some((seat) => retained.has(seat.id) && snapshot.members[seat.id] && !seat.worktree)
      || Boolean(integration && !snapshot.integration && !snapshot.baseline);
    const identify = ({ id, handle }: Seat) => ({ id, handle });
    const origin = forkOrigin(store, taskId);
    return {
      restoreMembers: restoreMembers.map(identify),
      dismissMembers: this.laterTaskHires(seats, snapshot).map(identify),
      restoreIntegration: Boolean(integration && (snapshot.integration || snapshot.baseline)),
      leadUsesProjectDir: Boolean(store.tasks.getTask(taskId)?.projectDir && (!origin || origin.isolatedWorktree === false)),
      mergedIntoTarget,
      restoreBlockedReason: mergedIntoTarget ? MERGED_MESSAGE : missing ? INCOMPLETE_MESSAGE : null,
    };
  }

  async rollback(params: CommandParams<'checkpoint/rollback'>, seat: Seat, closeSession: () => Promise<void>) {
    const { task, marker, repo, projectDir, ref } = this.locate(params);
    const { mode, turnSeq } = params;
    this.validateRollback(params);
    if (!repo || !projectDir) throw new KernelError('not_found', '检查点所属的 Git 仓库已不可用');
    if (!marker.before) throw new KernelError('not_found', '此回合缺少开始检查点');
    const wt = this.ownedWorktree(seat);
    if (!wt) throw new KernelError('conflict', '此成员的独立工作树已不可用');
    await this.assertStateTokenMatches(params, params.expectedStateToken);
    const snapshot = await readCheckpoint(repo, ref('before'));

    let recoveryRef: string | null = null;
    if (mode === 'restore_files') {
      recoveryRef = checkpointRef(task.id, seat.id, marker.key, newId('recovery'));
      const restored = await this.ctx.worktrees.restoreTurnCheckpoint(wt, projectDir, snapshot, recoveryRef, closeSession);
      this.ctx.emit('worktree/updated', { worktree: restored });
    } else {
      await closeSession();
    }

    const { store } = this.ctx;
    const receipt = store.tx(() => {
      store.runtime.forgetSeatNativeSessions(task.id, seat.id);
      return store.board.appendEvent({
        taskId: task.id, kind: 'system', from: { kind: 'kernel' }, refs: [turnSeq],
        body: `@${seat.handle} 已回退到 #${turnSeq} 回合开始前，${mode === 'keep_changes' ? '保留了当前工作树' : '已还原独立工作树'}。`,
        payload: { type: 'checkpoint_rollback', seatId: seat.id, contextBeforeSeq: marker.contextBeforeSeq, recoveryRef } satisfies CheckpointRollbackReceipt,
        createdAt: this.ctx.now(),
      });
    });
    this.ctx.emit('board/appended', { event: receipt });
    return { receiptSeq: receipt.seq };
  }

  private validateRollback({ mode, confirmed }: CommandParams<'checkpoint/rollback'>) {
    if (confirmed !== true || (mode !== 'restore_files' && mode !== 'keep_changes')) {
      throw new KernelError('bad_request', '请确认回退方式');
    }
  }

  private readTaskBase(repo: string, snapshot: TaskCheckpoint): Promise<GitCheckpoint | null> {
    if (snapshot.integration) return readCheckpoint(repo, snapshot.integration.ref);
    if (snapshot.baseline) return readCheckpointBaseline(repo, snapshot.baseline.ref);
    return Promise.resolve(null);
  }

  async rollbackTask(
    params: CommandParams<'checkpoint/rollback'>,
    stopTask: () => Promise<void>,
    dismissSeat: (seat: Seat) => Promise<Seat>,
    resumeWorktree: () => Promise<void>,
    clearPlans: (seatIds: SeatId[]) => void,
  ) {
    this.validateRollback(params);
    const { task, marker, projectDir, seatId } = this.locate(params);
    const { store, worktrees } = this.ctx;
    const snapshot = marker.taskSnapshots?.before;
    if (!snapshot) throw new KernelError('not_found', '此回合缺少任务开始检查点');
    const restore = params.mode === 'restore_files';
    const validate = () => {
      if (store.tasks.getTask(task.id)?.status === 'archived') throw new KernelError('conflict', '任务已归档');
      const impact = this.taskImpact(task.id, snapshot);
      if (restore && impact.restoreBlockedReason) throw new KernelError('conflict', impact.restoreBlockedReason);
    };
    validate();
    await this.assertStateTokenMatches(params, params.expectedStateToken);
    await stopTask();
    validate();
    await this.assertStateTokenMatches(params, params.expectedStateToken);

    const seats = store.tasks.listSeats(task.id);
    const historical = new Set(snapshot.activeSeatIds);
    const dismiss = this.laterTaskHires(seats, snapshot);
    const dismissIds = new Set(dismiss.map((seat) => seat.id));

    const recoveryRefs: NonNullable<CheckpointRollbackReceipt['recoveryRefs']> = [];
    const repo = snapshot.repo ?? store.tasks.taskExt(task.id).repoRoot;
    if (projectDir && repo && (restore || dismiss.some((seat) => seat.worktree))) {
      const entries: TaskWorktreeRestore[] = [];
      const integration = store.runtime.worktree(task.id, null);
      const base = restore ? await this.readTaskBase(repo, snapshot) : null;
      const add = (worktree: WorktreeInfo, target?: TaskWorktreeRestore['target']) => {
        const recoveryRef = checkpointRef(task.id, worktree.seatId ?? seatId, marker.key, newId('recovery'));
        entries.push({ worktree, recoveryRef, target });
        recoveryRefs.push({ seatId: worktree.seatId, ref: recoveryRef });
      };
      if (integration && base) add(integration, {
        checkpoint: base, state: snapshot.integration?.state ?? 'ready', baseSha: snapshot.integration?.baseSha ?? base.head,
      });
      for (const seat of seats) {
        if (!restore || seat.lifecycle !== 'active' || seat.role !== 'member' || !historical.has(seat.id) || !seat.worktree) continue;
        const recorded = snapshot.members[seat.id];
        if (recorded) {
          add(seat.worktree, { checkpoint: await readCheckpoint(repo, recorded.ref), state: recorded.state, baseSha: recorded.baseSha });
        } else if (base) {
          // Inherited writers may first get their own worktree after this checkpoint.
          add(seat.worktree, { checkpoint: await readCheckpointBaseline(repo, base.head), state: 'ready', baseSha: base.head });
        }
      }
      for (const seat of dismiss) if (seat.worktree) add(seat.worktree);
      for (const worktree of await worktrees.restoreTaskCheckpoints(task.id, projectDir, repo, entries, validate)) {
        this.ctx.emit('worktree/updated', { worktree });
      }
    }
    if (!restore) await resumeWorktree();

    const dismissed: Seat[] = [];
    const failed: Seat[] = [];
    for (const seat of dismiss) {
      try {
        await dismissSeat(seat);
        dismissed.push(seat);
      } catch {
        failed.push(seat);
      }
    }
    const dismissedIds = new Set(dismissed.map((seat) => seat.id));
    const seatIds = seats.filter((seat) => seat.lifecycle === 'active' && !dismissedIds.has(seat.id)).map((seat) => seat.id);
    const changedGates: BoardSeq[] = [];
    const { receipt, clearedPlans } = store.tx(() => {
      const clearedPlans = store.seatPlans.deleteTask(task.id);
      const now = this.ctx.now();
      const originalQueue = new Set(snapshot.queueIds);
      for (const item of store.board.listQueued(task.id)) {
        if (!originalQueue.has(item.id) || dismissIds.has(item.seatId)) store.board.deleteQueued(task.id, item.id);
      }
      for (const seat of seats) {
        if (seat.lifecycle !== 'active' && !dismissIds.has(seat.id)) continue;
        store.runtime.forgetSeatNativeSessions(task.id, seat.id);
        const pending = store.board.deliveriesFor(task.id, seat.id, ['pending', 'delivered', 'unknown_outcome'])
          .filter((delivery) => delivery.seq >= marker.contextBeforeSeq || dismissedIds.has(seat.id));
        store.board.setDeliveryState(task.id, seat.id, pending.map(({ seq }) => seq), 'failed', now);
        if (!dismissedIds.has(seat.id)) {
          store.tasks.updateSeat(task.id, seat.id, { runtime: 'idle', statusReason: null });
          store.tasks.updateSeatExt(task.id, seat.id, { crashCount: 0 });
        }
      }
      const originalAssignments = new Map(snapshot.assignments.map((a) => [a.id, a]));
      const cancelled = new Set<Assignment['id']>();
      for (const a of store.workflow.assignmentsOf(task.id)) {
        const original = originalAssignments.get(a.id);
        const changed = !original || a.updatedAt !== original.updatedAt || a.state !== original.state
          || a.reviewRound !== original.reviewRound || a.deliverySha !== original.deliverySha;
        const activityLater = a.state !== 'accepted' && (
          store.board.deliveryCheckEvents(task.id, a.id, a.reviewRound + 1).some((event) => event.seq > snapshot.boardSeq)
          || (a.state === 'in_review' && store.board.assignmentEventRefs(task.id, a.id, a.reviewRound).some((seq) => seq > snapshot.boardSeq))
        );
        if (a.state === 'cancelled' || (a.state === 'accepted' && !restore)
          || (!changed && !activityLater && !dismissedIds.has(a.seatId))) continue;
        store.workflow.updateAssignment(task.id, a.id, { state: 'cancelled' }, now);
        cancelled.add(a.id);
      }
      const note = '任务已回退，该事项已自动关闭。';
      for (const gate of store.gates.pendingGates(task.id, DECISION_GATE_KINDS)) {
        const payload = gate.payload as { type: string; assignmentId?: Assignment['id']; askerSeatId?: SeatId; seatId?: SeatId; seatIds?: SeatId[] };
        const affectedSeats = [
          ...(payload.askerSeatId ? [payload.askerSeatId] : []),
          ...(payload.seatId ? [payload.seatId] : []),
          ...(Array.isArray(payload.seatIds) ? payload.seatIds : []),
        ];
        if (gate.seq <= snapshot.boardSeq && !(payload.assignmentId && cancelled.has(payload.assignmentId))
          && !affectedSeats.some((id) => dismissedIds.has(id))) continue;
        store.gates.updatePayload(task.id, gate.seq, supersededGatePayload(payload, note, now, true));
        changedGates.push(gate.seq);
      }
      if (store.tasks.getTask(task.id)?.status !== 'active') store.tasks.updateTask(task.id, { status: 'active' }, now);
      store.tasks.updateTaskExt(task.id, { pingpongCount: 0, stallStage: 0, pauseReason: null });
      const receipt = store.board.appendEvent({
        taskId: task.id, kind: 'system', from: { kind: 'kernel' }, refs: [params.turnSeq],
        body: `任务已回退到 #${params.turnSeq} 回合开始前，${restore ? '已还原检查点涉及的独立工作树' : '已保留继续在岗成员和集成工作树的当前改动'}。`
          + (dismissed.length ? `已解雇 ${dismissed.map((seat) => `@${seat.handle}`).join('、')}。` : '')
          + (failed.length ? `${failed.map((seat) => `@${seat.handle}`).join('、')} 的工作树清理或解雇失败，请重试回退。` : ''),
        payload: {
          type: 'checkpoint_rollback', seatId, seatIds, contextBeforeSeq: marker.contextBeforeSeq,
          recoveryRef: recoveryRefs.find((entry) => entry.seatId === null)?.ref ?? null, recoveryRefs,
          ...(failed.length ? { dismissalFailures: failed.map((seat) => seat.id) } : {}),
        } satisfies CheckpointRollbackReceipt,
        createdAt: now,
      });
      return { receipt, clearedPlans };
    });
    clearPlans(clearedPlans);
    this.ctx.emit('board/appended', { event: receipt });
    for (const id of seatIds) emitSeat(this.ctx, task.id, id);
    for (const seq of changedGates) this.ctx.emit('board/updated', { event: store.gates.getGateEvent(task.id, seq)! });
    this.ctx.emit('queue/updated', { taskId: task.id, queue: store.board.listQueued(task.id) });
    emitTask(this.ctx, task.id);
    return { receiptSeq: receipt.seq };
  }

  async memberTarget(taskId: TaskId, seat: Seat, turnSeq: unknown, phase: CheckpointPhase): Promise<TurnCheckpointTarget> {
    if (seat.role !== 'member' || seat.access !== 'write') throw new KernelError('bad_request', '请选择写岗成员');
    const seq = turnSeq === undefined ? this.ctx.store.board.latestMemberCheckpoint(taskId, seat.id, phase) : turnSeq;
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) throw new KernelError('not_found', '没有可用的成员回合检查点');
    const target = { taskId, turnSeq: seq as BoardSeq };
    const info = await this.get(target);
    if (info.seatId !== seat.id || info.scope === 'task' || !info[phase]) {
      throw new KernelError('not_found', '所选回合没有该成员的检查点');
    }
    return target;
  }

  async forkSource(params: CommandParams<'checkpoint/fork'>): Promise<{
    checkpoint: GitCheckpoint | null; origin: CheckpointForkOrigin; source: BoardRecord; projectDir: string | null; repo: string | null;
  }> {
    const { event, marker, repo, seatId, projectDir, ref } = this.locate(params);
    const { phase } = params;
    if (phase !== 'before' && phase !== 'after') throw new KernelError('bad_request', '请选择回合开始前或结束后的检查点');
    if (!marker[phase]) throw new KernelError('not_found', '此回合缺少所选检查点');
    const snapshot = marker.taskSnapshots?.[phase];
    let checkpoint: GitCheckpoint | null = null;
    if (marker.scope === 'task') {
      if (!snapshot) throw new KernelError('not_found', '此回合缺少所选任务检查点');
      if (snapshot.repo) {
        checkpoint = await this.readTaskBase(snapshot.repo, snapshot);
        if (!checkpoint) throw new KernelError('conflict', '此回合没有可用于分叉的集成快照或仓库 HEAD');
      }
    } else {
      if (!repo || !projectDir) throw new KernelError('not_found', '检查点所属的 Git 仓库已不可用');
      checkpoint = await readCheckpoint(repo, ref(phase));
    }
    return {
      checkpoint, source: event, projectDir, repo: snapshot ? snapshot.repo : repo,
      origin: {
        type: 'checkpoint_fork', seatId, phase, sourceTaskId: event.taskId, sourceTurnSeq: event.seq,
        contextBeforeSeq: phase === 'before' ? marker.contextBeforeSeq : event.seq + 1,
        isolatedWorktree: checkpoint !== null,
      },
    };
  }
}

export function forkOrigin(store: Store, taskId: TaskId): CheckpointForkOrigin | null {
  return (store.board.lastSystemEvent(taskId, 'checkpoint_fork')?.payload as CheckpointForkOrigin | undefined) ?? null;
}

/** Read the logical conversation through a timeline boundary, following earlier rewinds. */
function conversation(store: Store, taskId: TaskId, seatId: SeatId, beforeSeq: number, limit: number): BoardRecord[] {
  const rows: BoardRecord[] = [];
  while (rows.length < limit && beforeSeq > 1) {
    const boundary = store.board.lastCheckpointRollback(taskId, seatId, beforeSeq);
    rows.push(...store.board.checkpointConversation(taskId, seatId, boundary?.seq ?? 0, beforeSeq, limit - rows.length));
    if (!boundary) break;
    beforeSeq = (boundary.payload as CheckpointRollbackReceipt).contextBeforeSeq;
  }
  return rows.reverse();
}

export function checkpointRelay(store: Store, seat: Seat): string | null {
  const { taskId, id } = seat;
  const end = (store.board.headSeq(taskId) ?? 0) + 1;
  const rollback = store.board.lastCheckpointRollback(taskId, id, end);
  const origin = seat.role === 'lead' ? forkOrigin(store, taskId) : null;
  if (!rollback && !origin) return null;
  const local = conversation(store, taskId, id, end, HISTORY_LENGTH);
  const inherited: BoardRecord[][] = [];
  let remaining = HISTORY_LENGTH - local.length;
  let cursor = origin;
  while (cursor && remaining > 0) {
    const source = conversation(store, cursor.sourceTaskId, cursor.seatId, cursor.contextBeforeSeq, remaining);
    inherited.push(source);
    remaining -= source.length;
    cursor = store.tasks.getTask(cursor.sourceTaskId)?.leadSeatId === cursor.seatId ? forkOrigin(store, cursor.sourceTaskId) : null;
  }
  const lines = [...inherited.reverse().flat(), ...local].map((event) => {
    const label = event.fromSnapshot?.handle ?? '用户';
    return `[${event.taskId === taskId ? '' : '来源任务 '}#${event.seq} ${label}] ${event.body.replace(/\s+/g, ' ').slice(0, 500)}`;
  });
  const headline = rollback ? '会话已从历史检查点回退，请根据当前工作树继续。' : '此任务从历史检查点分叉，请根据当前工作树继续。';
  return [headline, ...lines].join('\n');
}
