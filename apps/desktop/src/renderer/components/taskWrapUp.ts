import { parseGatePayload, type BoardEvent, type BoardSeq, type FieldRecord, type Seat, type TaskId, type TaskSnapshot } from '@swarmide/shared';
import { EXPERIENCE_ACTION_LABEL } from './experience/experienceHelpers';
import { parseExperienceRecordedEvent, parseFieldRecordAutoConfirmedEvent } from './timeline/mainline';

// ---- 任务收尾回执 ----

export interface WrapUpItem {
  key: string;
  /** 对应的看板序号；记录不在已加载的看板事件里时为 null（不提供跳转）。 */
  seq: BoardSeq | null;
  text: string;
}

export interface WrapUpReceipt {
  experiences: WrapUpItem[];
  records: WrapUpItem[];
  profiles: WrapUpItem[];
}

export const wrapUpTotal = (r: WrapUpReceipt): number => r.experiences.length + r.records.length + r.profiles.length;

/**
 * 汇总本任务的收尾成果：
 * - 经验：看板上的经验沉淀/整理事件，已撤销的不算；
 * - 实测：以内核当前已确认的实测记录为准（store.fieldRecords，按本任务过滤），这样部分撤回、后续忽略都能实时反映；
 *   看板事件只用来给每条记录找跳转序号（以最后一次出现为准）；
 * - 简历：已生效的模型简历（L3）更新。
 */
export function summarizeWrapUp(events: readonly BoardEvent[], confirmedRecords: readonly FieldRecord[], taskId: TaskId): WrapUpReceipt {
  const experiences: WrapUpItem[] = [];
  const profiles: WrapUpItem[] = [];
  const recordSeq = new Map<string, BoardSeq>();

  for (const ev of events) {
    const exp = parseExperienceRecordedEvent(ev);
    if (exp) {
      if (!exp.undone) experiences.push({ key: `exp-${ev.seq}`, seq: ev.seq, text: `${EXPERIENCE_ACTION_LABEL[exp.action]}「${exp.title}」` });
      continue;
    }
    const auto = parseFieldRecordAutoConfirmedEvent(ev);
    if (auto) {
      for (const id of auto.recordIds) recordSeq.set(id, ev.seq);
      continue;
    }
    const gate = parseGatePayload(ev.payload);
    if (gate?.type === 'field_record_batch') {
      for (const r of gate.records) recordSeq.set(r.id, ev.seq);
    } else if (gate?.type === 'field_record') {
      recordSeq.set(gate.record.id, ev.seq);
    } else if (gate?.type === 'profile_update_proposal' && gate.status === 'approved') {
      const rev = typeof gate.appliedRev === 'number' ? ` r${gate.appliedRev}` : '';
      profiles.push({ key: `prof-${ev.seq}`, seq: ev.seq, text: `${gate.profileKey}${rev}：${gate.rationale}` });
    }
  }

  const records = confirmedRecords
    .filter((r) => r.taskId === taskId && r.status === 'confirmed')
    .map((r): WrapUpItem => ({ key: `rec-${r.id}`, seq: recordSeq.get(r.id) ?? null, text: `@${r.seatHandle} ${r.summary}` }));

  return { experiences, records, profiles };
}

// ---- 闲置历史成员 ----

/**
 * 把在职成员分成「本任务参与」与「闲置历史成员」。闲置判定以内核快照的 idleRosterSeatIds 为唯一来源
 * （花名册副本、空闲、本任务零参与，由内核按结构化数据计算）；前端只排除快照之后已离职或已开始工作的成员，
 * 真正移除时内核还会再复核一次。
 */
export function partitionMemberSeats(snapshot: TaskSnapshot): { active: Seat[]; idle: Seat[] } {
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
