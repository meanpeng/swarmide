import type { BoardSeq, EpochMs, SeatId } from '../core';
import type { AskUserQuestion, AskUserQuestionAnswer, AskUserResolvedBy } from '../ask-user';
import type { DecisionOwner } from './gate-state';

export interface AskUserGatePayload extends DecisionOwner {
  type: 'ask_user';
  status: 'pending' | 'resolved';
  question: string;
  options: string[];
  /** 规范化后的问题列表（旧版单题归一为 1 题）；`question`/`options`/`multiSelect` 保留首题以兼容旧消费方。 */
  questions?: AskUserQuestion[];
  askerSeatId?: SeatId;
  askerHandle?: string;
  multiSelect?: boolean;
  /** 自动按推荐项执行的时间；null 表示未启用或已暂停/取消。 */
  autoResolveAt?: EpochMs | null;
  timeoutSeconds?: number;
  timeoutPaused?: boolean;
  resolvedBy?: AskUserResolvedBy;
  answers?: AskUserQuestionAnswer[];
  answer?: string;
  selectedOption?: string | null;
  selectedOptions?: string[];
  decidedAt?: EpochMs;
  receiptSeq?: BoardSeq;
  answeredAt?: EpochMs;
  answerSeq?: BoardSeq;
  seatHandle?: string;
}

export interface AskUserAnswerPayload {
  type: 'ask_user_answer';
  gateSeq: BoardSeq;
  answer: string;
  selectedOption: string | null;
  askerSeatId: SeatId;
  answers?: AskUserQuestionAnswer[];
  resolvedBy?: AskUserResolvedBy;
}
