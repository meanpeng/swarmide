import type { EngineSessionId, EpochMs, NormEvent, Seat, SeatId, StopReason, SystemPayloadOf, TaskId } from '@swarmide/shared';
import type { OrchestratorContext } from '../context';

type Trigger = SystemPayloadOf<'context_compacted'>['trigger'];
type Unplaced<T> = Omit<T, 'anchor' | 'links' | 'severity'>;
type Ref = { taskId: TaskId; seatId: SeatId };
type Result = Pick<Extract<NormEvent, { type: 'compacted' }>, 'preTokens' | 'postTokens'>;

const tokens = (n: number): string => (n < 1000 ? String(n) : `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`);

function usageText({ preTokens: pre, postTokens: post }: Result): string {
  if (pre !== null && post !== null) return `：${tokens(pre)} → ${tokens(post)}`;
  return pre !== null ? `（压缩前 ${tokens(pre)}，压缩后的占用在下一条消息后更新）` : '';
}

/** Native context compactions in progress (memory only), and the board fact each one ends with. */
export class Compactions {
  private readonly running = new Map<EngineSessionId, Ref & { trigger: Trigger; startedAt: EpochMs }>();

  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly changed: (taskId: TaskId) => void,
  ) {}

  since(id: EngineSessionId): EpochMs | null {
    return this.running.get(id)?.startedAt ?? null;
  }

  /** The engine's own start report of a requested compaction keeps the request's trigger and start time. */
  start(id: EngineSessionId, ref: Ref, trigger: Trigger): void {
    if (this.running.has(id)) return;
    this.running.set(id, { ...ref, trigger, startedAt: this.ctx.now() });
    this.changed(ref.taskId);
  }

  /** The session was resumed under a new id while its compaction was already being shown. */
  move(from: EngineSessionId, to: EngineSessionId): void {
    const entry = this.running.get(from);
    if (!entry || from === to) return;
    this.running.delete(from);
    this.running.set(to, entry);
    this.changed(entry.taskId);
  }

  /** Appends the request fact; the caller pushes it after its transaction commits. */
  requested(seat: Seat, mode: 'native' | 'summary_relay', previousSessionId: EngineSessionId | null) {
    return this.ctx.store.board.appendEvent({
      taskId: seat.taskId,
      kind: 'system',
      from: { kind: 'kernel' },
      body: !seat.currentSessionId
        ? `@${seat.handle} 当前没有可压缩的会话。`
        : mode === 'native'
          ? `开始压缩 @${seat.handle} 的上下文。`
          : `@${seat.handle} 的原会话无法压缩，已改为换新会话：下一条消息只带近期进展摘要，更早的对话细节不保留。`,
      payload: { type: 'context_compact_requested', seatId: seat.id, mode, hadSession: Boolean(seat.currentSessionId), previousSessionId },
      createdAt: this.ctx.now(),
    });
  }

  /** Antigravity confirms a compaction only on a later turn, so there may be no running entry any more. */
  completed(id: EngineSessionId, ref: Ref, result: Result): void {
    const entry = this.drop(id);
    this.append(ref, `已压缩 @${this.handleOf(ref)} 的上下文${usageText(result)}。`, {
      type: 'context_compacted',
      seatId: ref.seatId,
      trigger: entry?.trigger ?? 'manual',
      confirmed: true,
      preTokens: result.preTokens,
      postTokens: result.postTokens,
      durationMs: entry ? this.ctx.now() - entry.startedAt : null,
    });
  }

  failed(id: EngineSessionId, reason: string): void {
    const entry = this.drop(id);
    if (!entry) return;
    const why = reason.trim().slice(0, 300);
    this.append(entry, `@${this.handleOf(entry)} 的上下文没有压缩成功：${why}`, {
      type: 'context_compact_failed',
      seatId: entry.seatId,
      trigger: entry.trigger,
      reason: why,
    });
  }

  /** The turn is over and the engine never said how the compaction went. */
  turnEnded(id: EngineSessionId, stop: StopReason): void {
    if (!this.running.has(id)) return;
    if (stop !== 'end_turn') return this.failed(id, stop === 'interrupted' ? '已中断' : '引擎出错');
    const entry = this.drop(id)!;
    this.append(entry, `@${this.handleOf(entry)} 的上下文压缩已结束，引擎没有报告结果；下一条消息后可看上下文占用是否下降。`, {
      type: 'context_compacted',
      seatId: entry.seatId,
      trigger: entry.trigger,
      confirmed: false,
      preTokens: null,
      postTokens: null,
      durationMs: this.ctx.now() - entry.startedAt,
    });
  }

  drop(id: EngineSessionId) {
    const entry = this.running.get(id);
    if (!entry) return undefined;
    this.running.delete(id);
    this.changed(entry.taskId);
    return entry;
  }

  clear(): void {
    this.running.clear();
  }

  private handleOf(ref: Ref): string {
    return this.ctx.store.tasks.getSeat(ref.taskId, ref.seatId)?.handle ?? ref.seatId;
  }

  private append(
    ref: Ref,
    body: string,
    payload: Unplaced<SystemPayloadOf<'context_compacted'>> | Unplaced<SystemPayloadOf<'context_compact_failed'>>,
  ): void {
    const event = this.ctx.store.board.appendEvent({
      taskId: ref.taskId,
      kind: 'system',
      from: { kind: 'kernel' },
      body,
      payload,
      createdAt: this.ctx.now(),
    });
    this.ctx.emit('board/appended', { event });
  }
}
