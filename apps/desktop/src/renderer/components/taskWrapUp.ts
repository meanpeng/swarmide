import { type BoardEvent, type BoardSeq, type Seat, type TaskSnapshot } from '@swarmide/shared';
import { EXPERIENCE_ACTION_LABEL } from './experience/experienceHelpers';
import { parseExperienceRecordedEvent } from './timeline/mainline';

// ---- 任务收尾回执 ----

export interface WrapUpItem {
  key: string;
  /** 对应的看板序号；记录不在已加载的看板事件里时为 null（不提供跳转）。 */
  seq: BoardSeq | null;
  text: string;
}

export function summarizeWrapUp(events: readonly BoardEvent[]): WrapUpItem[] {
  return events.flatMap((event) => {
    const experience = parseExperienceRecordedEvent(event);
    return experience && !experience.undone
      ? [
          {
            key: `exp-${event.seq}`,
            seq: event.seq,
            text: `${experience.pendingApproval ? '提交' : EXPERIENCE_ACTION_LABEL[experience.action]}「${experience.title}」`,
          },
        ]
      : [];
  });
}

// ---- 闲置历史成员 ----

/**
 * 把在职成员分成「本任务参与」与「闲置历史成员」。闲置判定以内核快照的 idleRosterSeatIds 为唯一来源
 * （花名册副本、空闲、本任务零参与，由内核按结构化数据计算）；前端只排除快照之后已离职或已开始工作的成员，
 * 真正移除时内核还会再复核一次。
 */
export function partitionMemberSeats(snapshot: Pick<TaskSnapshot, 'seats' | 'idleRosterSeatIds'>): { active: Seat[]; idle: Seat[] } {
  const idleIds = new Set(snapshot.idleRosterSeatIds ?? []);
  const active: Seat[] = [];
  const idle: Seat[] = [];
  for (const seat of snapshot.seats) {
    if (seat.role !== 'member' || seat.lifecycle === 'dismissed') continue;
    if (idleIds.has(seat.id) && seat.runtime === 'idle') idle.push(seat);
    else active.push(seat);
  }
  return { active, idle };
}
