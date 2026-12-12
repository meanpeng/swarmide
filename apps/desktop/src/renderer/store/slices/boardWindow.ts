import type { BoardEvent, KernelClient, TaskId, TaskSnapshot } from '@swarmide/shared';
import { BOARD_PAGE_LIMIT, JUMP_MAX_PAGES, SKIP, type SyncContext } from '../sync/context';
import { mergeBoardEvents } from '../taskState';

/**
 * Active task's loaded board window: the contiguous floor used as a paging cursor and on-demand
 * paging for explicit jumps (e.g. SearchModal hits older than the initial 200-event window).
 */
export class BoardWindowSlice {
  constructor(private readonly ctx: SyncContext) {}

  async summariesFor(c: KernelClient, snapshot: Pick<TaskSnapshot, 'task' | 'turnSummaries'>, events: readonly BoardEvent[]) {
    const known = new Set<string>(snapshot.turnSummaries.map((summary) => summary.kernelTurnId));
    const missing = [
      ...new Set(events.flatMap((event) => (event.kernelTurnId && !known.has(event.kernelTurnId) ? [event.kernelTurnId] : []))),
    ];
    const batches = [];
    for (let offset = 0; offset < missing.length; offset += BOARD_PAGE_LIMIT) {
      batches.push(c.call('turn/summaries', { taskId: snapshot.task.id, kernelTurnIds: missing.slice(offset, offset + BOARD_PAGE_LIMIT) }));
    }
    return (await Promise.all(batches)).flat();
  }

  updateFloor(taskId: TaskId, retained: BoardEvent[], latestPage: BoardEvent[]): void {
    const floors = this.ctx.boardFloorByTask;
    if (latestPage.length < BOARD_PAGE_LIMIT) {
      floors.set(taskId, 0);
      return;
    }
    const pageFloor = latestPage.reduce((min, e) => Math.min(min, e.seq), Number.POSITIVE_INFINITY);
    const prevFloor = floors.get(taskId);
    const retainedMax = retained.reduce((max, e) => Math.max(max, e.seq), 0);
    // Keep the older floor only if the retained window still connects to the fresh latest page.
    floors.set(taskId, prevFloor !== undefined && retained.length && retainedMax >= pageFloor ? Math.min(prevFloor, pageFloor) : pageFloor);
  }

  /** Ensures `seq` is inside the loaded board window, paging older events in from the tracked floor. */
  async ensureSeqLoaded(c: KernelClient, taskId: TaskId, seq: number, valid: () => boolean): Promise<boolean> {
    const { ctx } = this;
    const floors = ctx.boardFloorByTask;
    const loaded = () => ctx.state.boardEvents.filter((e) => e.taskId === taskId);
    if (loaded().some((e) => e.seq === seq)) return true;
    const pages: BoardEvent[] = [];
    let cursor: number | null = loaded().length ? (floors.get(taskId) ?? null) : null;
    let found = false;
    for (let i = 0; i < JUMP_MAX_PAGES; i++) {
      // Target inside (or above) the contiguous window but not loaded: it does not exist.
      if (cursor !== null && cursor <= seq) break;
      const page = await c.call(
        'board/page',
        cursor === null ? { taskId, limit: BOARD_PAGE_LIMIT } : { taskId, beforeSeq: cursor as BoardEvent['seq'], limit: BOARD_PAGE_LIMIT },
      );
      if (!valid()) return false;
      if (!page.length) {
        cursor = 0;
        break;
      }
      const oldest = page.reduce((min, e) => Math.min(min, e.seq), Number.POSITIVE_INFINITY);
      if (cursor !== null && oldest >= cursor) break;
      pages.push(...page);
      cursor = page.length < BOARD_PAGE_LIMIT ? 0 : oldest;
      if (page.some((e) => e.seq === seq)) {
        found = true;
        break;
      }
    }
    if (!valid()) return false;
    if (pages.length) {
      const snapshot = ctx.state.snapshot;
      if (snapshot?.task.id === taskId) {
        const summaries = await this.summariesFor(c, snapshot, pages);
        if (!valid()) return false;
        ctx.patchActiveSnap(
          taskId,
          (active) => {
            const known = new Set(active.turnSummaries.map((s) => s.kernelTurnId));
            return { ...active, turnSummaries: [...active.turnSummaries, ...summaries.filter((s) => !known.has(s.kernelTurnId))] };
          },
          false,
        );
      }
      // Keep the live (possibly updated) copy of any event that is already loaded.
      const boardEvents = mergeBoardEvents(pages, loaded());
      if (cursor !== null) {
        const prev = floors.get(taskId);
        floors.set(taskId, prev === undefined ? cursor : Math.min(prev, cursor));
      }
      ctx.setState({ boardEvents }, SKIP);
    }
    return found;
  }
}
