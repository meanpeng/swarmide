import type { ExperienceRecalledEventPayload } from '@swarmide/shared';
import type { RecallTurnResult } from '../../experience/service';
import type { ActiveTurnState, OrchestratorContext } from '../context';

export function recordTurnRecall(ctx: OrchestratorContext, turn: ActiveTurnState, recall: RecallTurnResult, trackSession: boolean) {
  if (!recall.items.length || !recall.commit({ trackSession })) return null;
  const seat = ctx.store.tasks.getSeat(turn.taskId, turn.seatId);
  if (!seat) return null;
  const entries = recall.items.map(({ entry: { id, scope, seatHandle, category, title }, matchedBy }) => ({
    id,
    scope,
    seatHandle,
    category,
    title,
    matchedBy,
  }));
  const payload: ExperienceRecalledEventPayload = {
    type: 'experience_recalled',
    projectDir: recall.projectDir,
    seatId: seat.id,
    seatHandle: seat.handle,
    turnId: turn.turnId,
    entries,
  };
  const titles = entries.map(({ title }) => `「${title}」`).join('、');
  return ctx.store.board.appendEvent({
    taskId: turn.taskId,
    kind: 'system',
    from: { kind: 'kernel' },
    body: `已为 @${seat.handle} 主动召回 ${entries.length} 条工作区经验：${titles}`,
    payload,
    turnId: turn.turnId,
    kernelTurnId: turn.kernelTurnId,
    createdAt: ctx.now(),
  });
}
