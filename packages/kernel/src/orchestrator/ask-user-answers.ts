import {
  ASK_USER_DEFAULT_TIMEOUT_SECONDS,
  askUserTitle,
  formatAskUserAnswer,
  type AskUserGatePayload,
  type AskUserQuestion,
  type AskUserQuestionAnswer,
  type BoardSeq,
  type SeatId,
} from '@swarmide/shared';
import { KernelError } from '../errors';

/** ask_user answer handling that needs no store: answer validation, the stored gate shape, and receipt / timeout wording. */

export type StoredAskUserGate = AskUserGatePayload & { questions: AskUserQuestion[]; askerSeatId: SeatId; askerHandle: string };

/** 校验并规范化结构化回答：每题至多一项；单选至多 1 个选项；选项必须来自候选；未列出的题视为跳过。 */
export function canonicalAskUserAnswers(questions: AskUserQuestion[], raw: AskUserQuestionAnswer[]): AskUserQuestionAnswer[] {
  const byIndex = new Map<number, AskUserQuestionAnswer>();
  for (const a of raw) {
    if (!a || typeof a !== 'object' || !Number.isInteger(a.questionIndex) || a.questionIndex < 0 || a.questionIndex >= questions.length) {
      throw new KernelError('bad_request', `answers 含无效的 questionIndex：${String((a as { questionIndex?: unknown })?.questionIndex)}`);
    }
    if (byIndex.has(a.questionIndex)) throw new KernelError('bad_request', `问题 ${a.questionIndex + 1} 重复作答`);
    byIndex.set(a.questionIndex, a);
  }
  return questions.map((q, i) => {
    const a = byIndex.get(i);
    const customText = typeof a?.customText === 'string' && a.customText.trim() ? a.customText.trim() : undefined;
    const selected = [
      ...new Set((Array.isArray(a?.selectedOptions) ? a!.selectedOptions : []).map((o) => String(o).trim()).filter(Boolean)),
    ];
    if (!a || a.skipped === true || (!selected.length && customText === undefined)) {
      if (a && a.skipped !== true) throw new KernelError('bad_request', `问题 ${i + 1} 需要选择选项、填写内容，或标记跳过`);
      return { questionIndex: i, selectedOptions: [], skipped: true };
    }
    for (const o of selected) if (!q.options.includes(o)) throw new KernelError('bad_request', `选项「${o}」不在问题 ${i + 1} 的候选项中`);
    if (!q.multiSelect && selected.length > 1) throw new KernelError('bad_request', `问题 ${i + 1} 为单选，只能选择 1 项`);
    return { questionIndex: i, selectedOptions: selected, ...(customText !== undefined ? { customText } : {}) };
  });
}

/** Receipt text sent back to the asker (and lead) once an ask_user gate is answered by the user, the lead or the timeout. */
export function askUserReceiptBody(params: {
  actor: 'user' | 'lead' | 'timeout';
  timeoutSeconds: StoredAskUserGate['timeoutSeconds'];
  questions: AskUserQuestion[];
  answers: AskUserQuestionAnswer[];
  askerHandle: string;
  gateSeq: BoardSeq;
}): string {
  const { actor, questions, answers, askerHandle, gateSeq } = params;
  if (actor === 'timeout') {
    const secs = typeof params.timeoutSeconds === 'number' ? params.timeoutSeconds : ASK_USER_DEFAULT_TIMEOUT_SECONDS;
    const lines = answers.map(
      (a, i) =>
        `${i + 1}. ${questions[i]!.question}：${a.skipped ? '（无候选项，已跳过；请按最优默认方案自行推进，并在交付中说明所做假设）' : formatAskUserAnswer(a)}`,
    );
    return `[用户 ${formatTimeout(secs)}未回复，已自动采纳推荐项] @${askerHandle} 的提问（#${gateSeq}）：\n${lines.join('\n')}`;
  }
  const title = askUserTitle(questions);
  const answer =
    questions.length === 1
      ? formatAskUserAnswer(answers[0])
      : answers.map((a, i) => `${i + 1}. ${questions[i]!.question}：${formatAskUserAnswer(a)}`).join('\n');
  return `${actor === 'lead' ? '主控' : '用户'}回答了 @${askerHandle} 的提问（#${gateSeq}${questions.length > 1 ? `，共 ${questions.length} 题` : `「${title.slice(0, 60)}」`}）：${questions.length > 1 ? '\n' : ''}${answer}`;
}

export function formatTimeout(seconds: number): string {
  return seconds % 60 === 0 ? `${seconds / 60} 分钟` : `${seconds} 秒`;
}
