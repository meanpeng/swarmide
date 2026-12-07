import { useState } from 'react';
import { Check, CheckCircle2, Clock, PauseCircle } from 'lucide-react';
import { formatAskUserAnswer, normalizeAskUserQuestions, type AskUserAnswerPayload, type AskUserGatePayload, type AskUserQuestion, type AskUserQuestionAnswer, type BoardEvent } from '@swarmide/shared';
import { Badge } from '@/components/ui';
import { useSwarmSelector } from '../../store/SwarmContext';
import { MarkdownContent } from '../MarkdownContent';
import { ActivityDisclosure } from '../timeline/ActivityRow';
import { ReceiptDot } from './cardPrimitives';

export interface AskUserCardProps { payload: AskUserGatePayload; askerHandle?: string; }

export function askUserQuestionsOf(payload: AskUserGatePayload): AskUserQuestion[] {
  return payload.questions?.length ? payload.questions : normalizeAskUserQuestions(payload as { questions?: unknown; question?: unknown; options?: unknown; multiSelect?: unknown });
}

function legacyAnswers(payload: AskUserGatePayload): AskUserQuestionAnswer[] {
  const selectedOptions = payload.selectedOptions ?? (payload.selectedOption ? [payload.selectedOption] : []);
  const answer = payload.answer?.trim();
  const customText = answer && answer !== selectedOptions.join('、') ? answer : undefined;
  return selectedOptions.length || customText ? [{ questionIndex: 0, selectedOptions, ...(customText ? { customText } : {}) }] : [];
}

const oneLine = (text: string) => text.replace(/\s*\n+\s*/g, ' ').trim();

function receiptHead(resolvedBy: string | undefined, leadOwned: boolean, handle: string): string {
  if (resolvedBy === 'timeout') return '已超时按推荐自动执行';
  if (resolvedBy === 'cancelled') return '已取消提问并暂停任务';
  return `${resolvedBy === 'lead' || leadOwned ? '主控' : ''}已回答 @${handle}`;
}

const receiptIcon = (resolvedBy: string | undefined) =>
  resolvedBy === 'timeout' ? <Clock className="text-muted-foreground" />
    : resolvedBy === 'cancelled' ? <PauseCircle className="text-muted-foreground" />
      : <CheckCircle2 className="text-muted-foreground" />;

export function AskUserCard({ payload, askerHandle }: AskUserCardProps) {
  const [open, setOpen] = useState(false);
  const displayHandle = askerHandle || payload.askerHandle || payload.seatHandle || '主控';
  const questions = askUserQuestionsOf(payload);
  const cancelled = payload.resolvedBy === 'cancelled';
  const structured = Boolean(payload.answers?.length);
  const answers = structured ? payload.answers! : cancelled ? [] : legacyAnswers(payload);
  const summary = !structured
    ? oneLine(payload.answer || answers[0]?.selectedOptions.join('、') || '已提交回答')
    : oneLine(questions.length <= 1 ? formatAskUserAnswer(answers[0]) : answers.map((a) => formatAskUserAnswer(a)).join('；'));
  const byIndex = new Map(answers.map((a) => [a.questionIndex, a]));

  return (
    <ActivityDisclosure
      data-testid="ask-user-receipt" data-resolved-by={payload.resolvedBy ?? 'user'} open={open} onOpenChange={setOpen}
      icon={receiptIcon(payload.resolvedBy)}
      label={<><span className="text-foreground-secondary">{receiptHead(payload.resolvedBy, payload.decisionOwner === 'lead', displayHandle)}</span>{!cancelled && <><ReceiptDot /><MarkdownContent content={summary} inline interactiveLinks={false} /></>}</>}
    >
      {cancelled && <div className="text-2xs text-muted-foreground">@{displayHandle} 的提问已被你关闭，任务已暂停；未提交任何回答。</div>}
      {questions.map((q, i) => {
        const a = byIndex.get(i);
        return (
          <div key={i} data-testid={`ask-user-receipt-q-${i}`} className="space-y-1">
            <div className="text-2xs text-muted-foreground">{questions.length > 1 ? `问题 ${i + 1}/${questions.length}` : '原问题'}</div>
            <div className="text-foreground"><MarkdownContent content={q.question} compact preserveLineBreaks /></div>
            {!cancelled && (!a || a.skipped ? (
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
            ))}
          </div>
        );
      })}
    </ActivityDisclosure>
  );
}

export function AskUserReceiptNotice({ ev }: { ev: BoardEvent }) {
  const [open, setOpen] = useState(false);
  const p = ev.payload as (Omit<Partial<AskUserAnswerPayload>, 'type'> & { type?: string }) | null;
  const cancelled = p?.type === 'ask_user_cancelled';
  const resolvedBy = cancelled ? 'cancelled' : p?.resolvedBy;
  const askerHandle = useSwarmSelector((s) => s.snapshot?.seats.find((seat) => seat.id === p?.askerSeatId)?.handle);
  const summary = cancelled || !p?.answers?.length ? '' : oneLine(p.answers.map((a) => formatAskUserAnswer(a)).join('；'));
  return (
    <ActivityDisclosure
      data-testid="ask-user-receipt-notice" data-resolved-by={resolvedBy ?? 'user'} open={open} onOpenChange={setOpen}
      icon={receiptIcon(resolvedBy)}
      label={<><span className="text-foreground-secondary">{receiptHead(resolvedBy, false, askerHandle ?? '提问成员')}</span>{summary && <><ReceiptDot /><MarkdownContent content={summary} inline interactiveLinks={false} /></>}</>}
    >
      <div className="text-foreground"><MarkdownContent content={ev.body} compact preserveLineBreaks /></div>
    </ActivityDisclosure>
  );
}
