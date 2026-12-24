import type { ActiveTaskSlice } from '../slices/activeTask';
import type { ApprovalSlice } from '../slices/approvals';
import type { BoardWindowSlice } from '../slices/boardWindow';
import type { ExperienceSlice } from '../slices/experience';
import type { DraftMentionSlice } from '../slices/mentions';
import type { NoticeSlice } from '../slices/notices';
import type { SeatPlanSlice } from '../slices/seatPlans';
import type { StreamSlice } from '../slices/streams';
import type { SystemNotificationSlice } from '../slices/systemNotifications';
import type { TaskListSlice } from '../slices/taskList';
import type { TaskSeenSlice } from '../slices/taskSeen';
import type { SwarmActions } from '../swarmTypes';
import type { SyncContext } from './context';

/** The composed store internals handed to bindings and action factories. */
export interface StoreParts {
  readonly ctx: SyncContext;
  readonly approvals: ApprovalSlice;
  readonly taskList: TaskListSlice;
  readonly streams: StreamSlice;
  readonly notices: NoticeSlice;
  readonly board: BoardWindowSlice;
  readonly activeTask: ActiveTaskSlice;
  readonly seatPlans: SeatPlanSlice;
  readonly mentions: DraftMentionSlice;
  readonly experience: ExperienceSlice;
  readonly systemNotifications: SystemNotificationSlice;
  readonly taskSeen: TaskSeenSlice;
  /** Re-establishes the kernel connection (owned by the store composer). */
  readonly connect: () => Promise<void>;
  /** Late-bound handle to the composed public actions (for actions that call sibling actions). */
  readonly actions: () => SwarmActions;
}
