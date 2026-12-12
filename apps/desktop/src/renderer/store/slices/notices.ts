import type { TaskId } from '@swarmide/shared';
import { SKIP, type SyncContext } from '../sync/context';
import { NOTICE_AUTO_DISMISS_MS, type NoticeBanner } from '../taskState';

interface NoticeTimer {
  timer: ReturnType<typeof setTimeout> | null;
  remainingMs: number;
  startedAt: number | null;
}
const MAX_NOTICES = 4;

/** Toast banners: dedupe-by-content with counters, pausable auto-dismiss, bounded to MAX_NOTICES. */
export class NoticeSlice {
  private readonly timers = new Map<number, NoticeTimer>();
  private counter = 1;

  constructor(private readonly ctx: SyncContext) {}

  dispose(): void {
    for (const entry of this.timers.values()) if (entry.timer) clearTimeout(entry.timer);
    this.timers.clear();
  }

  private clearTimer(id: number): void {
    const entry = this.timers.get(id);
    if (entry?.timer) clearTimeout(entry.timer);
    this.timers.delete(id);
  }

  private scheduleAutoDismiss(id: number, durationMs: number): void {
    this.clearTimer(id);
    const safeMs = Math.max(200, durationMs);
    const timer = setTimeout(() => {
      this.timers.delete(id);
      this.ctx.setState({ notices: this.ctx.state.notices.filter((n) => n.id !== id) }, SKIP);
    }, safeMs);
    this.timers.set(id, { timer, remainingMs: safeMs, startedAt: Date.now() });
  }

  dismiss = (id: number): void => {
    this.clearTimer(id);
    this.ctx.setState({ notices: this.ctx.state.notices.filter((n) => n.id !== id) }, SKIP);
  };

  pause = (id: number): void => {
    const entry = this.timers.get(id);
    if (!entry?.timer || entry.startedAt === null) return;
    clearTimeout(entry.timer);
    this.timers.set(id, { timer: null, remainingMs: Math.max(400, entry.remainingMs - (Date.now() - entry.startedAt)), startedAt: null });
  };

  resume = (id: number): void => {
    const entry = this.timers.get(id);
    if (entry && entry.timer === null) this.scheduleAutoDismiss(id, entry.remainingMs);
  };

  push = (level: NoticeBanner['level'], message: string, taskId: TaskId | null = null): void => {
    const durationMs = NOTICE_AUTO_DISMISS_MS[level],
      msg = message.trim();
    if (!msg) return;
    const prev = this.ctx.state.notices;
    const dupIdx = prev.findIndex((n) => n.level === level && n.message === msg && n.taskId === taskId);
    if (dupIdx >= 0) {
      const existing = prev[dupIdx]!;
      const merged: NoticeBanner = { ...existing, count: (existing.count ?? 1) + 1, createdAt: Date.now() };
      const paused = this.timers.get(existing.id)?.startedAt === null;
      this.ctx.setState(
        {
          notices: paused
            ? prev.map((n) => (n.id === existing.id ? merged : n))
            : [...prev.slice(0, dupIdx), ...prev.slice(dupIdx + 1), merged],
        },
        SKIP,
      );
      if (!paused) this.scheduleAutoDismiss(existing.id, durationMs);
      return;
    }
    const id = this.counter++;
    const appended: NoticeBanner[] = [...prev, { id, level, message: msg, taskId, count: 1, createdAt: Date.now() }];
    if (appended.length > MAX_NOTICES) for (const ev of appended.slice(0, appended.length - MAX_NOTICES)) this.clearTimer(ev.id);
    this.ctx.setState({ notices: appended.slice(-MAX_NOTICES) }, SKIP);
    this.scheduleAutoDismiss(id, durationMs);
  };
}
