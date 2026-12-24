import { isHostInterruptedStatusReason, type Seat, type SeatRuntime, type TaskActivityState, type TaskStatus } from '@swarmide/shared';

interface ActivitySeat {
  runtime: SeatRuntime;
  statusReason: string | null;
}

interface TaskActivityFacts {
  status: TaskStatus;
  /** Active seats only. */
  seats: readonly ActivitySeat[];
  todoCount: number;
  backgroundTaskCount: number;
  openAssignments: number;
  verifyingAssignments: number;
}

/** The app quit or crashed during this seat's turn, and nobody has resumed it yet. */
const interruptedByHost = (s: ActivitySeat): boolean => s.runtime === 'idle' && isHostInterruptedStatusReason(s.statusReason);

/** The single rule behind `TaskSummary.activityState` and `TaskActivityView.state`; order documented on `TaskActivityState`. */
export function taskActivityState(f: TaskActivityFacts): TaskActivityState {
  const has = (...runtimes: SeatRuntime[]) => f.seats.some((s) => runtimes.includes(s.runtime));
  if (has('running', 'queued')) return 'running';
  if (f.verifyingAssignments > 0) return 'checking';
  if (f.backgroundTaskCount > 0) return 'background';
  if (f.todoCount > 0) return 'needs_user';
  if (has('awaiting_approval')) return 'running'; // the approval is being decided without the user
  if (has('quota_blocked')) return 'quota_blocked';
  if (has('failed')) return 'failed';
  if (f.seats.some(interruptedByHost)) return 'host_interrupted';
  if (f.status === 'paused') return 'paused';
  if (f.status === 'completed') return 'completed';
  return f.openAssignments > 0 ? 'stalled' : 'idle';
}

const LIVE: readonly Seat['runtime'][] = ['running', 'queued', 'awaiting_approval'];
export const isLiveRuntime = (runtime: SeatRuntime): boolean => LIVE.includes(runtime);
