import type {
  AgentMessagePayload, BoardEvent, BoardSeq, CheckpointPhase, CommandParams,
  Seat, SeatId, TaskId, TurnCheckpointTarget,
} from '@swarmide/shared';
import type { Store } from '../db/store';
import { KernelError } from '../errors';
import { newId } from '../util/ids';
import { checkpointRef, readCheckpoint, type GitCheckpoint } from '../worktree/checkpoints';
import { gitExec } from '../worktree/git';
import type { ActiveTurnState, OrchestratorContext } from './context';

export interface CheckpointForkOrigin {
  type: 'checkpoint_fork';
  sourceTaskId: TaskId;
  sourceTurnSeq: BoardSeq;
  seatId: SeatId;
  phase: CheckpointPhase;
  contextBeforeSeq: BoardSeq | number;
}

interface CheckpointRollbackReceipt {
  type: 'checkpoint_rollback';
  seatId: SeatId;
  contextBeforeSeq: BoardSeq;
  recoveryRef: string | null;
}

const HISTORY_LENGTH = 12;

export class TurnCheckpoints {
  constructor(private readonly ctx: OrchestratorContext) {}

  private ownedWorktree(seat: Seat) {
    const { store } = this.ctx;
    const wt = store.worktree(seat.taskId, seat.id);
    if (wt || seat.role !== 'lead') return wt;
    return forkOrigin(store, seat.taskId) ? store.worktree(seat.taskId, null) : null;
  }

  captureBefore(turn: ActiveTurnState, seat: Seat): Promise<void> | undefined {
    const wt = this.ownedWorktree(seat);
    if (!wt || this.ctx.store.getSession(turn.sessionId)?.cwd !== wt.path) return;
    turn.checkpoint = {
      key: turn.kernelTurnId, contextBeforeSeq: Math.min(...turn.deliveredSeqs) as BoardSeq, before: false, after: false,
    };
    return this.capture(turn, seat, 'before');
  }

  captureAfter(turn: ActiveTurnState, seat: Seat): Promise<void> | undefined {
    if (turn.checkpoint) return this.capture(turn, seat, 'after');
  }

  private async capture(turn: ActiveTurnState, seat: Seat, phase: CheckpointPhase): Promise<void> {
    const wt = this.ownedWorktree(seat);
    const projectDir = this.ctx.store.getTask(turn.taskId)?.projectDir;
    if (!wt || !projectDir || !turn.checkpoint) return;
    try {
      await this.ctx.worktrees.captureTurnCheckpoint(wt, projectDir, checkpointRef(turn.taskId, seat.id, turn.kernelTurnId, phase));
      turn.checkpoint[phase] = true;
    } catch {
      this.ctx.emit('kernel/notice', {
        taskId: turn.taskId, level: 'warn',
        message: `@${seat.handle} 的回合${phase === 'before' ? '开始' : '结束'}检查点保存失败，请检查工作树的 Git 状态。`,
      });
    }
  }

  private locate(target: TurnCheckpointTarget) {
    const { taskId, turnSeq } = target;
    const { store } = this.ctx;
    if (!Number.isSafeInteger(turnSeq) || turnSeq < 1) throw new KernelError('bad_request', '请选择有效的回合');
    const task = store.getTask(taskId);
    if (!task) throw new KernelError('not_found', '任务不存在');
    const event = store.getEvent(taskId, turnSeq);
    const marker = (event?.payload as AgentMessagePayload | null)?.checkpoint;
    if (event?.kind !== 'agent_message' || event.from.kind !== 'seat' || !marker || !/^kt_[\w-]+$/.test(marker.key)) {
      throw new KernelError('not_found', '此回合没有 Git 检查点');
    }
    const repo = store.taskExt(taskId).repoRoot;
    if (!repo || !task.projectDir) throw new KernelError('not_found', '检查点所属的 Git 仓库已不可用');
    const seatId = event.from.seatId;
    return { task, event, marker, repo, seatId, projectDir: task.projectDir, ref: (phase: CheckpointPhase) => checkpointRef(taskId, seatId, marker.key, phase) };
  }

  async get(target: TurnCheckpointTarget) {
    const { seatId, marker, repo, ref } = this.locate(target);
    const exists = async (phase: CheckpointPhase) => marker[phase] && (await gitExec(repo, ['show-ref', '--verify', '--quiet', ref(phase)])).code === 0;
    const [before, after] = await Promise.all([exists('before'), exists('after')]);
    return { ...target, seatId, before, after };
  }

  rollbackSeat(target: TurnCheckpointTarget): Seat {
    const { task, seatId } = this.locate(target);
    const seat = this.ctx.store.getSeat(task.id, seatId);
    if (task.status === 'archived' || seat?.lifecycle !== 'active') {
      throw new KernelError('conflict', '此回合所属的任务或岗位已结束');
    }
    return seat;
  }

  async rollback(params: CommandParams<'checkpoint/rollback'>, seat: Seat, closeSession: () => Promise<void>) {
    const { task, marker, repo, projectDir, ref } = this.locate(params);
    const { mode, confirmed, turnSeq } = params;
    if (confirmed !== true || (mode !== 'restore_files' && mode !== 'keep_changes')) {
      throw new KernelError('bad_request', '请确认回退方式');
    }
    if (!marker.before) throw new KernelError('not_found', '此回合缺少开始检查点');
    const wt = this.ownedWorktree(seat);
    if (!wt) throw new KernelError('conflict', '此岗位的独立工作树已不可用');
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
      store.forgetSeatNativeSessions(task.id, seat.id);
      return store.appendEvent({
        taskId: task.id, kind: 'system', from: { kind: 'kernel' }, refs: [turnSeq],
        body: `@${seat.handle} 已回退到 #${turnSeq} 回合开始前，${mode === 'keep_changes' ? '保留了当前工作树' : '已还原独立工作树'}。`,
        payload: { type: 'checkpoint_rollback', seatId: seat.id, contextBeforeSeq: marker.contextBeforeSeq, recoveryRef } satisfies CheckpointRollbackReceipt,
        createdAt: this.ctx.now(),
      });
    });
    this.ctx.emit('board/appended', { event: receipt });
    return { receiptSeq: receipt.seq };
  }

  async forkSource(params: CommandParams<'checkpoint/fork'>): Promise<{
    checkpoint: GitCheckpoint; origin: CheckpointForkOrigin; source: BoardEvent; projectDir: string; repo: string;
  }> {
    const { event, marker, repo, seatId, projectDir, ref } = this.locate(params);
    const { phase } = params;
    if (phase !== 'before' && phase !== 'after') throw new KernelError('bad_request', '请选择回合开始前或结束后的检查点');
    if (!marker[phase]) throw new KernelError('not_found', '此回合缺少所选检查点');
    const checkpoint = await readCheckpoint(repo, ref(phase));
    return {
      checkpoint, source: event, projectDir, repo,
      origin: {
        type: 'checkpoint_fork', seatId, phase, sourceTaskId: event.taskId, sourceTurnSeq: event.seq,
        contextBeforeSeq: phase === 'before' ? marker.contextBeforeSeq : event.seq + 1,
      },
    };
  }
}

export function forkOrigin(store: Store, taskId: TaskId): CheckpointForkOrigin | null {
  return (store.lastSystemEvent(taskId, 'checkpoint_fork')?.payload as CheckpointForkOrigin | undefined) ?? null;
}

/** Read the logical conversation through a timeline boundary, following earlier rewinds. */
function conversation(store: Store, taskId: TaskId, seatId: SeatId, beforeSeq: number, limit: number): BoardEvent[] {
  const rows: BoardEvent[] = [];
  while (rows.length < limit && beforeSeq > 1) {
    const boundary = store.lastCheckpointRollback(taskId, seatId, beforeSeq);
    rows.push(...store.checkpointConversation(taskId, seatId, boundary?.seq ?? 0, beforeSeq, limit - rows.length));
    if (!boundary) break;
    beforeSeq = (boundary.payload as CheckpointRollbackReceipt).contextBeforeSeq;
  }
  return rows.reverse();
}

export function checkpointRelay(store: Store, seat: Seat): string | null {
  const { taskId, id } = seat;
  const end = (store.headSeq(taskId) ?? 0) + 1;
  const rollback = store.lastCheckpointRollback(taskId, id, end);
  const origin = seat.role === 'lead' ? forkOrigin(store, taskId) : null;
  if (!rollback && !origin) return null;
  const local = conversation(store, taskId, id, end, HISTORY_LENGTH);
  const source = origin ? conversation(store, origin.sourceTaskId, origin.seatId, origin.contextBeforeSeq, HISTORY_LENGTH - local.length) : [];
  const lines = [...source, ...local].map((event) => {
    const label = event.fromSnapshot?.handle ?? '用户';
    return `[${event.taskId === taskId ? '' : '来源任务 '}#${event.seq} ${label}] ${event.body.replace(/\s+/g, ' ').slice(0, 500)}`;
  });
  const headline = rollback ? '会话已从历史检查点回退，请根据当前工作树继续。' : '此任务从历史检查点分叉，请根据当前工作树继续。';
  return [headline, ...lines].join('\n');
}
