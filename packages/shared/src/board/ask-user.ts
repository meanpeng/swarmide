import type { BoardSeq, EpochMs, SeatId } from '../core';
import type { AskUserQuestion, AskUserQuestionAnswer, AskUserResolvedBy } from '../ask-user';
import type { DecisionOwner } from './gate-state';

export interface AskUserGatePayload extends DecisionOwner {
  type: 'ask_user';
  status: 'pending' | 'resolved';
  questions: AskUserQuestion[];
  askerSeatId?: SeatId;
  askerHandle?: string;
  /** 自动按推荐项执行的时间；null 表示未启用或已暂停/取消。 */
  autoResolveAt?: EpochMs | null;
  timeoutSeconds?: number;
  timeoutPaused?: boolean;
  resolvedBy?: AskUserResolvedBy;
  answers?: AskUserQuestionAnswer[];
  /** 未经回答即收口（用户关闭、任务完成、提问者离岗）时的说明。 */
  resolution?: string;
  decidedAt?: EpochMs;
  receiptSeq?: BoardSeq;
}

export interface AskUserAnswerPayload {
  type: 'ask_user_answer';
  gateSeq: BoardSeq;
  askerSeatId: SeatId;
  answers: AskUserQuestionAnswer[];
  resolvedBy?: AskUserResolvedBy;
}
