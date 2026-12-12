import type {
  BoardRecord,
  ComposerDraft,
  ComposerRoute,
  MentionRejection,
  SeatId,
  Task,
  TaskId,
  UserMessagePayload,
} from '@swarmide/shared';
import { type ActiveTurnState, deriveTitle, type OrchestratorContext } from '../context';
import { resolveRoute, type RouteResolution } from './router';

/** Writing a user's composer message to the board: route resolution, delivery and mention rows, and task resume / first title. */

export const recipientOf = (res: RouteResolution): SeatId => (res.route!.mode === 'lead' ? res.leadSeatId : res.route!.seatId);

export function appendUserMessage(
  ctx: OrchestratorContext,
  draft: ComposerDraft & { clientMessageId: string },
  extra: Pick<UserMessagePayload, 'deliveryMode' | 'queuedAt'>,
  inTx?: () => void,
  steerTurn?: ActiveTurnState,
): { ok: true; event: BoardRecord; route: ComposerRoute } | { ok: false; rejections: MentionRejection[] } {
  const { store } = ctx;
  let created: BoardRecord | null = null,
    route: ComposerRoute | null = null,
    rejections: MentionRejection[] = [],
    resumed: Task | null = null;
  store.tx(() => {
    const res = resolveRoute(store, draft);
    if (res.rejections.length > 0 || !res.route) {
      rejections = res.rejections;
      return;
    }
    route = res.route;
    const now = ctx.now();
    const attachments = Array.isArray(draft.attachments) && draft.attachments.length ? draft.attachments : undefined;
    const body = draft.text.trim()
      ? draft.text
      : attachments
        ? attachments.map((a) => `[${a.kind === 'image' ? '图片' : '文件'}: ${a.name}]`).join(' ')
        : draft.text;
    const payload: UserMessagePayload | undefined =
      attachments || steerTurn || extra.deliveryMode !== undefined
        ? {
            route: res.route,
            mentions: draft.mentions,
            ...(attachments ? { attachments } : {}),
            ...extra,
            ...(steerTurn ? { deliveryMode: 'steer' } : {}),
          }
        : undefined;
    const ev = store.board.appendEvent({
      taskId: draft.taskId,
      kind: 'user_message',
      from: { kind: 'user' },
      body,
      payload,
      turnId: steerTurn?.turnId,
      kernelTurnId: steerTurn?.kernelTurnId,
      route: res.route,
      clientMessageId: draft.clientMessageId,
      createdAt: now,
    });
    store.board.insertDelivery(draft.taskId, ev.seq, recipientOf(res), res.route.mode);
    for (const m of res.mentions) store.board.insertMention(draft.taskId, ev.seq, m.seatId, m.start, m.end);
    resumed = applyUserInput(ctx, draft.taskId, now, ev.seq === 1 ? deriveTitle(body) : null);
    inTx?.();
    created = store.board.getEvent(draft.taskId, ev.seq)!;
  });
  if (rejections.length > 0 || !created || !route) return { ok: false, rejections };
  if (resumed) ctx.emit('task/updated', { task: resumed });
  ctx.emit('board/appended', { event: created });
  return { ok: true, event: created, route };
}

export function applyUserInput(ctx: OrchestratorContext, taskId: TaskId, now: number, firstTitle: string | null): Task | null {
  const { store } = ctx;
  const task = store.tasks.getTask(taskId)!;
  store.tasks.updateTaskExt(taskId, { pauseReason: null });
  const patch: Partial<Pick<Task, 'status' | 'title'>> = {};
  if (task.status === 'paused') patch.status = 'active';
  if (firstTitle && task.title === '新任务') patch.title = firstTitle;
  if (Object.keys(patch).length) {
    store.tasks.updateTask(taskId, patch, now);
    return store.tasks.getTask(taskId)!;
  }
  store.tasks.touchTask(taskId, now);
  return null;
}
