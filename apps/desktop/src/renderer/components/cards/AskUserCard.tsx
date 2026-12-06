import { useState } from 'react';
import { Check, CheckCircle2, Clock, PauseCircle } from 'lucide-react';
import { formatAskUserAnswer, normalizeAskUserQuestions, type AskUserAnswerPayload, type AskUserGatePayload, type AskUserQuestion, type AskUserQuestionAnswer, type BoardEvent } from '@swarmide/shared';
import { Badge } from '@/components/ui';
import { MarkdownContent } from '../MarkdownContent';
import { ActivityDisclosure } from '../timeline/ActivityRow';

export interface AskUserCardProps {
  payload: AskUserGatePayload;
  askerHandle?: string;
}

/** 归一后的题目列表；历史单题 payload 同样得到 1 题。 */
export function askUserQuestionsOf(payload: AskUserGatePayload): AskUserQuestion[] {
  if (payload.questions?.length) return payload.questions;
  return normalizeAskUserQuestions(payload as { questions?: unknown; question?: unknown; options?: unknown; multiSelect?: unknown });
}

/** 历史单题回执没有结构化 answers：保留所选项，旧 answer 原文（可能已含「补充说明」）与选项不同时整段作为回答原文展示。 */
function legacyAnswers(payload: AskUserGatePayload): AskUserQuestionAnswer[] {
  const selectedOptions = payload.selectedOptions ?? (payload.selectedOption ? [payload.selectedOption] : []);
  const answer = payload.answer?.trim();
  const customText = answer && answer !== selectedOptions.join('、') ? answer : undefined;
  if (!selectedOptions.length && !customText) return [];
  return [{ questionIndex: 0, selectedOptions, ...(customText ? { customText } : {}) }];
}

const oneLine = (text: string) => text.replace(/\s*\n+\s*/g, ' ').trim();

function receiptSummary(questions: AskUserQuestion[], answers: AskUserQuestionAnswer[], structured: boolean, legacyText: string | undefined): string {
  // 历史记录直接用旧 answer 原文做摘要，避免「选项 + 含选项的原文」重复。
  if (!structured) return oneLine(legacyText || answers[0]?.selectedOptions.join('、') || '已提交回答');
  if (questions.length <= 1) return oneLine(formatAskUserAnswer(answers[0]));
  return oneLine(answers.map((a) => formatAskUserAnswer(a)).join('；'));
}

function receiptHead(resolvedBy: string | undefined, leadOwned: boolean, handle: string): string {
  if (resolvedBy === 'timeout') return '已超时按推荐自动执行';
  if (resolvedBy === 'cancelled') return '已取消提问并暂停任务';
  if (resolvedBy === 'lead' || leadOwned) return `主控已回答 @${handle}`;
  return `已回答 @${handle}`;
}

const receiptIcon = (resolvedBy: string | undefined) =>
  resolvedBy === 'timeout' ? <Clock className="text-muted-foreground" />
    : resolvedBy === 'cancelled' ? <PauseCircle className="text-muted-foreground" />
      : <CheckCircle2 className="text-muted-foreground" />;

/** 时间线里已解决 ask_user 的折叠回执：区分用户/主控/超时/取消，展开后逐题查看。 */
export function AskUserCard({ payload, askerHandle }: AskUserCardProps) {
  const [open, setOpen] = useState(false);
  const displayHandle = askerHandle || payload.askerHandle || payload.seatHandle || '主控';
  const questions = askUserQuestionsOf(payload);
  const cancelled = payload.resolvedBy === 'cancelled';
  const structured = Boolean(payload.answers?.length);
  const answers = structured ? payload.answers! : cancelled ? [] : legacyAnswers(payload);
  const summary = receiptSummary(questions, answers, structured, payload.answer);
  const byIndex = new Map(answers.map((a) => [a.questionIndex, a]));
  const head = receiptHead(payload.resolvedBy, payload.decisionOwner === 'lead', displayHandle);
  const icon = receiptIcon(payload.resolvedBy);

  return (
    <ActivityDisclosure
      data-testid="ask-user-receipt"
      data-resolved-by={payload.resolvedBy ?? 'user'}
      open={open}
      onOpenChange={setOpen}
      icon={icon}
      label={(
        <>
          <span className="text-foreground/85">{head}</span>
          {!cancelled && <><span className="mx-1.5 text-muted-foreground/60">·</span><MarkdownContent content={summary} inline interactiveLinks={false} /></>}
        </>
      )}
    >
      {cancelled && <div className="text-2xs text-muted-foreground">@{displayHandle} 的提问已被你关闭，任务已暂停；未提交任何回答。</div>}
      {questions.map((q, i) => {
        const a = byIndex.get(i);
        return (
          <div key={i} data-testid={`ask-user-receipt-q-${i}`} className="space-y-1">
            <div className="text-2xs text-muted-foreground">{questions.length > 1 ? `问题 ${i + 1}/${questions.length}` : '原问题'}</div>
            <div className="text-foreground"><MarkdownContent content={q.question} compact preserveLineBreaks /></div>
            {!cancelled && (
              !a || a.skipped ? (
                <div className="text-2xs text-muted-foreground">（已跳过）</div>
              ) : (
                <div className="space-y-1">
                  {a.selectedOptions.length > 0 && (
                    <div className="flex flex-wrap gap-1">
                      {a.selectedOptions.map((opt) => (
                        <Badge key={opt} variant="success"><Check className="size-2.5 shrink-0" /><MarkdownContent content={opt} inline interactiveLinks={false} /></Badge>
                      ))}
                    </div>
                  )}
                  {a.customText && <div className="text-foreground"><MarkdownContent content={a.customText} compact preserveLineBreaks /></div>}
                </div>
              )
            )}
          </div>
        );
      })}
    </ActivityDisclosure>
  );
}

/**
 * 原提问 gate 不在已加载/可见范围时，单独渲染回答/取消系统事件：同样是一行紧凑的折叠回执，
 * 不走 SystemNotice（其关键词匹配会把含「失败」等字样的答案误渲染成展开的警告条）。
 */
export function AskUserReceiptNotice({ ev }: { ev: BoardEvent }) {
  const [open, setOpen] = useState(false);
  const p = ev.payload as (Omit<Partial<AskUserAnswerPayload>, 'type'> & { type?: string }) | null;
  const cancelled = p?.type === 'ask_user_cancelled';
  const resolvedBy = cancelled ? 'cancelled' : p?.resolvedBy;
  const handleMatch = /@([^\s的）)]+)/.exec(ev.body);
  const head = receiptHead(resolvedBy, false, handleMatch?.[1] ?? '提问岗位');
  const summary = cancelled ? '' : p?.answers?.length ? oneLine(p.answers.map((a) => formatAskUserAnswer(a)).join('；')) : oneLine(p?.answer ?? '');
  return (
    <ActivityDisclosure
      data-testid="ask-user-receipt-notice"
      data-resolved-by={resolvedBy ?? 'user'}
      open={open}
      onOpenChange={setOpen}
      icon={receiptIcon(resolvedBy)}
      label={(
        <>
          <span className="text-foreground/85">{head}</span>
          {summary && <><span className="mx-1.5 text-muted-foreground/60">·</span><MarkdownContent content={summary} inline interactiveLinks={false} /></>}
        </>
      )}
    >
      <div className="text-foreground"><MarkdownContent content={ev.body} compact preserveLineBreaks /></div>
    </ActivityDisclosure>
  );
}
