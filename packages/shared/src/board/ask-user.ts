import type { BoardSeq, EpochMs, SeatId } from '../core';
import type { AskUserQuestion, AskUserQuestionAnswer, AskUserResolvedBy } from '../ask-user';
import type { DecisionOwner } from './gate-state';

export interface AskUserGatePayload extends DecisionOwner {
  type: 'ask_user';
  status: 'pending' | 'resolved';
  question: string;
  options: string[];
  /** 内核写入规范化问题列表。桌面提问卡片及其单题输入仍使用顶层字段。 */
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
