import type { SeatId, TaskId } from '@swarmide/shared';

type Check = { kind: 'preflight'; taskId: TaskId; seatId: SeatId } | { kind: 'merge-preview' | 'integration-worktree'; taskId: TaskId };

interface RunningCheck {
  check: Check;
  abort: AbortController;
  done: Promise<unknown>;
  running: boolean;
}

export class BackgroundChecks {
  private readonly entries = new Set<RunningCheck>();

  run<T>(check: Check, work: (signal: AbortSignal, release: () => void) => Promise<T>): Promise<T> {
    const abort = new AbortController();
    const done = Promise.resolve()
      .then(() =>
        work(abort.signal, () => {
          entry.running = false;
        }),
      )
      .finally(() => this.entries.delete(entry));
    const entry: RunningCheck = { check, abort, done, running: true };
    this.entries.add(entry);
    return done;
  }

  hasPreflight(taskId: TaskId, seatId?: SeatId): boolean {
    return this.has(taskId, (check) => check.kind === 'preflight' && (seatId === undefined || check.seatId === seatId));
  }

  hasMergePreview(taskId: TaskId): boolean {
    return this.has(taskId, (check) => check.kind === 'merge-preview');
  }

  private has(taskId: TaskId, matches: (check: Check) => boolean): boolean {
    for (const { check, running } of this.entries) if (running && check.taskId === taskId && matches(check)) return true;
    return false;
  }

  async cancel(taskId?: TaskId, seatId?: SeatId): Promise<void> {
    const entries = [...this.entries].filter(
      ({ check }) =>
        (taskId === undefined || check.taskId === taskId) &&
        (seatId === undefined || (check.kind === 'preflight' && check.seatId === seatId)),
    );
    for (const { abort } of entries) abort.abort();
    await Promise.allSettled(entries.map(({ done }) => done));
  }
}
