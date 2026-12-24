import { transferFiles, clipboardContent } from '../composer/clipboard';
import {
  isRecommendedLabel,
  recommendedOptionIndex,
  type AskUserGatePayload,
  type AskUserQuestion,
  type AskUserQuestionAnswer,
  type AttentionItem,
  type TaskId,
} from '@swarmide/shared';
import { attentionGates } from '../../store/taskState';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  CornerDownLeft,
  HelpCircle,
  Loader2,
  PauseCircle,
  Timer,
  X,
} from '@/lib/icons';
import { Alert, AlertDescription, Badge, Button, Textarea } from '@/components/ui';
import { cn } from '@/lib/utils';
import { useSwarmActions, useSwarmSelector } from '../../store/SwarmContext';
import { requestTimelineScrollToBottom } from '../../lib/timelineScrollBus';
import { MarkdownContent } from '../MarkdownContent';
import { errorMessage, useIntervalNow } from '../shared';

interface DraftAnswer {
  selected: string[];
  custom: string;
  skipped: boolean;
}
const EMPTY_DRAFT: DraftAnswer = { selected: [], custom: '', skipped: false };
const RECOMMENDED_PREFIX = /^\s*(?:\(\s*recommended\s*\)|（\s*推荐\s*）|\(\s*推荐\s*\)|（\s*recommended\s*）)\s*/i;
const displayLabel = (option: string) => (isRecommendedLabel(option) ? option.replace(RECOMMENDED_PREFIX, '') || option : option);
const isAnswered = (d: DraftAnswer | undefined) => Boolean(d && (d.skipped || d.selected.length > 0 || d.custom.trim()));

function toAskUserAnswers(drafts: readonly DraftAnswer[], count: number): AskUserQuestionAnswer[] {
  return Array.from({ length: count }, (_, questionIndex) => {
    const d = drafts[questionIndex] ?? EMPTY_DRAFT;
    const custom = d.custom.trim();
    if (d.skipped || (!d.selected.length && !custom)) return { questionIndex, selectedOptions: [], skipped: true };
    return { questionIndex, selectedOptions: [...d.selected], ...(custom ? { customText: custom } : {}) };
  });
}

function recommendedIndexFor(q: AskUserQuestion, timed: boolean): number | null {
  const idx = recommendedOptionIndex(q);
  if (idx === null) return null;
  return typeof q.recommendedIndex === 'number' || isRecommendedLabel(q.options[idx] ?? '') || timed ? idx : null;
}

const formatClock = (ms: number) => {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
};

function CountdownBadge({ autoResolveAt, paused }: { autoResolveAt: number | null | undefined; paused: boolean }) {
  const running = !paused && typeof autoResolveAt === 'number';
  const now = useIntervalNow(running);
  if (paused) {
    return (
      <Badge data-testid="ask-user-countdown" data-state="paused" variant="muted" className="shrink-0 gap-1 tabular-nums">
        <PauseCircle className="size-3" />
        <span>已暂停自动提交</span>
      </Badge>
    );
  }
  if (!running) return null;
  const remaining = autoResolveAt - now;
  return (
    <Badge data-testid="ask-user-countdown" data-state="running" variant="warning" className="shrink-0 gap-1 tabular-nums">
      <Timer className="size-3" />
      <span>{remaining > 0 ? `${formatClock(remaining)} 后按推荐继续` : '即将按推荐继续'}</span>
    </Badge>
  );
}

export interface AskUserWizardProps {
  payload: AskUserGatePayload;
  askerHandle?: string;
  onPauseTimeout?: () => Promise<void> | void;
  onSubmit: (answers: AskUserQuestionAnswer[]) => Promise<void> | void;
  onCancel: () => Promise<void> | void;
}

export function AskUserWizard({ payload, askerHandle, onPauseTimeout, onSubmit, onCancel }: AskUserWizardProps) {
  const { questions } = payload;
  const count = questions.length;
  const [index, setIndex] = useState(0);
  const [drafts, setDrafts] = useState<DraftAnswer[]>(() => questions.map(() => EMPTY_DRAFT));
  const [collapsed, setCollapsed] = useState(false);
  const [busy, setBusy] = useState<'submit' | 'cancel' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pausedLocally, setPausedLocally] = useState(false);
  const busyRef = useRef(false);
  const pauseSentRef = useRef(false);
  const otherInputRef = useRef<HTMLTextAreaElement>(null);
  const submitBtnRef = useRef<HTMLButtonElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [index]);

  const timed = typeof payload.autoResolveAt === 'number' || payload.timeoutPaused === true;
  const paused = payload.timeoutPaused === true || pausedLocally;
  const q = questions[Math.min(index, count - 1)]!;
  const draft = drafts[index] ?? EMPTY_DRAFT;
  const isLast = index >= count - 1;
  const unanswered = drafts.slice(0, count).reduce((n, d) => n + (isAnswered(d) ? 0 : 1), 0) + Math.max(0, count - drafts.length);
  const recIdx = recommendedIndexFor(q, timed);
  const displayHandle = askerHandle || payload.askerHandle || '主控';

  const markInteracted = useCallback(() => {
    if (pauseSentRef.current || typeof payload.autoResolveAt !== 'number' || payload.timeoutPaused) return;
    pauseSentRef.current = true;
    setPausedLocally(true);
    void Promise.resolve(onPauseTimeout?.()).catch(() => {
      pauseSentRef.current = false;
      setPausedLocally(false);
    });
  }, [onPauseTimeout, payload.autoResolveAt, payload.timeoutPaused]);

  const updateDraft = (i: number, fn: (d: DraftAnswer) => DraftAnswer) =>
    setDrafts((prev) => {
      const next = [...prev];
      next[i] = fn(prev[i] ?? EMPTY_DRAFT);
      return next;
    });

  const goTo = useCallback(
    (next: number) => {
      if (next < 0 || next >= count) return;
      markInteracted();
      setError(null);
      setIndex(next);
    },
    [count, markInteracted],
  );

  const pickOption = (option: string) => {
    if (busy) return;
    markInteracted();
    setError(null);
    if (q.multiSelect) {
      updateDraft(index, (d) => ({
        ...d,
        skipped: false,
        selected: d.selected.includes(option) ? d.selected.filter((o) => o !== option) : [...d.selected, option],
      }));
      return;
    }
    updateDraft(index, () => ({ selected: [option], custom: '', skipped: false }));
    if (!isLast) setIndex(index + 1);
  };

  const setCustom = (text: string) => {
    markInteracted();
    setError(null);
    updateDraft(index, (d) => ({
      ...d,
      skipped: false,
      custom: text,
      selected: !q.multiSelect && text.trim() ? [] : d.selected,
    }));
  };

  const skip = () => {
    if (busy) return;
    markInteracted();
    setError(null);
    updateDraft(index, () => ({ selected: [], custom: '', skipped: true }));
    if (!isLast) setIndex(index + 1);
  };

  const runAction = async (mode: 'submit' | 'cancel', fallback: string, fn: () => Promise<void> | void) => {
    if (busyRef.current || (mode === 'submit' && unanswered > 0)) return;
    busyRef.current = true;
    setBusy(mode);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(errorMessage(err, fallback));
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  };

  const insertFiles = (event: React.SyntheticEvent<HTMLTextAreaElement>, files: ReturnType<typeof transferFiles>) => {
    if (!files.length) return;
    event.preventDefault();
    if (busyRef.current) return;
    const input = event.currentTarget;
    const paths = files.map((f) => f.path).filter(Boolean);
    if (paths.length) {
      input.focus();
      input.setRangeText(paths.join('\n'), input.selectionStart, input.selectionEnd, 'end');
      setCustom(input.value);
    }
    if (paths.length < files.length) setError('无法获取文件路径，请拖入本地文件');
  };
  const advance = () => {
    if (busy) return;
    if (!isLast) goTo(index + 1);
    else submitBtnRef.current?.focus();
  };

  const keyHandlerRef = useRef<(e: KeyboardEvent) => void>(() => {});
  keyHandlerRef.current = (e: KeyboardEvent) => {
    if (collapsed || busy || e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.metaKey || e.ctrlKey || e.altKey) return;
    const target = e.target as HTMLElement | null;
    const idle = !target || target === document.body || target === document.documentElement;
    if (!idle && !rootRef.current?.contains(target)) return;
    if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      goTo(index - 1);
      return;
    }
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      goTo(index + 1);
      return;
    }
    if (e.key === 'Enter') {
      if (!target?.closest('button, a')) {
        e.preventDefault();
        advance();
      }
      return;
    }
    if (/^[1-9]$/.test(e.key)) {
      const n = Number(e.key) - 1;
      if (n < q.options.length) {
        e.preventDefault();
        pickOption(q.options[n]!);
      } else if (n === q.options.length) {
        e.preventDefault();
        otherInputRef.current?.focus();
      }
    }
  };
  useEffect(() => {
    const listener = (e: KeyboardEvent) => keyHandlerRef.current(e);
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, []);

  const closeButton = (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      data-testid="ask-user-close"
      aria-label="关闭提问并暂停任务"
      title="关闭提问并暂停任务"
      disabled={busy !== null}
      onClick={() => void runAction('cancel', '关闭提问失败，请重试', onCancel)}
      className="size-6 shrink-0 rounded-sm text-muted-foreground hover:text-foreground"
    >
      {busy === 'cancel' ? <Loader2 className="size-3.5 animate-spin" /> : <X className="size-3.5" />}
    </Button>
  );

  return (
    <div
      ref={rootRef}
      data-testid="ask-user-panel"
      data-collapsed={collapsed}
      className="mx-auto flex max-h-full w-full max-w-[780px] min-h-0 flex-col overflow-hidden rounded-[20px] bg-muted"
    >
      {collapsed ? (
        <div className="flex items-center gap-2 px-3.5 py-1.5">
          <HelpCircle className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="shrink-0 text-xs font-medium text-foreground">@{displayHandle} 待你回答</span>
          <div className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
            <MarkdownContent content={q.question} inline interactiveLinks={false} />
          </div>
          <CountdownBadge autoResolveAt={payload.autoResolveAt} paused={paused} />
          {count > 1 && (
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
              {index + 1}/{count}
            </span>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="展开问答"
            data-testid="ask-user-toggle"
            onClick={() => setCollapsed(false)}
            className="size-6 shrink-0 rounded-sm"
          >
            <ChevronUp className="size-3.5" />
          </Button>
          {closeButton}
        </div>
      ) : (
        <>
          <div className="flex shrink-0 items-center gap-2 px-3.5 pt-2 pb-1">
            <HelpCircle className="size-4 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
              @{displayHandle} 向你提问{q.multiSelect ? ' · 可多选' : ''}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <CountdownBadge autoResolveAt={payload.autoResolveAt} paused={paused} />
              {count > 1 && (
                <div
                  data-testid="ask-user-switcher"
                  className="flex shrink-0 items-center gap-0.5 text-xs text-muted-foreground tabular-nums"
                >
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label="上一题"
                    disabled={index === 0 || busy !== null}
                    onClick={() => goTo(index - 1)}
                    className="size-6 rounded-sm"
                  >
                    <ChevronLeft className="size-3.5" />
                  </Button>
                  <span data-testid="ask-user-progress">
                    {index + 1}/{count}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label="下一题"
                    disabled={isLast || busy !== null}
                    onClick={() => goTo(index + 1)}
                    className="size-6 rounded-sm"
                  >
                    <ChevronRight className="size-3.5" />
                  </Button>
                </div>
              )}
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="收起问答"
                data-testid="ask-user-toggle"
                onClick={() => setCollapsed(true)}
                className="size-6 shrink-0 rounded-sm"
              >
                <ChevronDown className="size-3.5" />
              </Button>
              {closeButton}
            </div>
          </div>

          <div ref={bodyRef} data-testid="ask-user-body" className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
            <div data-testid="ask-user-question" className="break-words px-3.5 pb-2 pl-[38px] text-ui font-medium text-foreground">
              <MarkdownContent content={q.question} compact preserveLineBreaks />
            </div>
            <div role={q.multiSelect ? 'group' : 'radiogroup'} aria-label="选项" className="space-y-1 px-3 pb-2">
              {q.options.map((option, i) => {
                const selected = draft.selected.includes(option);
                return (
                  <button
                    key={`${index}-${i}`}
                    type="button"
                    role={q.multiSelect ? 'checkbox' : 'radio'}
                    aria-checked={selected}
                    disabled={busy !== null}
                    data-testid={`ask-user-option-${i}`}
                    onClick={() => pickOption(option)}
                    className={cn(
                      'flex w-full cursor-pointer items-center gap-2.5 rounded-lg border px-2.5 py-2 text-left text-ui transition-colors disabled:cursor-not-allowed disabled:opacity-60',
                      selected
                        ? 'border-primary bg-background text-foreground'
                        : 'border-transparent bg-background text-foreground hover:border-input',
                    )}
                  >
                    <span
                      className={cn(
                        'flex size-5 shrink-0 items-center justify-center rounded-md text-xs font-semibold tabular-nums',
                        selected ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground',
                      )}
                    >
                      {i + 1}
                    </span>
                    <span className="min-w-0 flex-1 break-words">
                      <MarkdownContent content={displayLabel(option)} inline interactiveLinks={false} />
                    </span>
                    {i === recIdx && (
                      <Badge data-testid="ask-user-recommended" variant="muted" className="shrink-0 px-1.5 py-0 text-xs">
                        推荐
                      </Badge>
                    )}
                  </button>
                );
              })}
              <div
                data-testid="ask-user-other-row"
                onClick={() => otherInputRef.current?.focus()}
                className={cn(
                  'flex w-full items-center gap-2.5 rounded-lg border px-2.5 py-1 text-ui transition-colors',
                  draft.custom.trim() ? 'border-primary bg-background' : 'border-transparent bg-background focus-within:border-input',
                )}
              >
                <span className="flex size-5 shrink-0 items-center justify-center rounded-md bg-muted text-xs font-semibold text-muted-foreground tabular-nums">
                  {q.options.length + 1}
                </span>
                <Textarea
                  rows={1}
                  ref={otherInputRef}
                  onPaste={(e) => insertFiles(e, clipboardContent(e.clipboardData).files)}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => insertFiles(e, transferFiles(e.dataTransfer))}
                  value={draft.custom}
                  disabled={busy !== null}
                  data-testid="ask-user-custom-input"
                  aria-label="Other（输入自定义回答）"
                  placeholder={q.options.length ? 'Other（输入自定义回答）' : '输入你的回答…'}
                  onFocus={markInteracted}
                  onChange={(e) => setCustom(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
                      e.preventDefault();
                      advance();
                    }
                  }}
                  className="min-h-7 max-h-44 field-sizing-content resize-none py-1 min-w-0 flex-1 border-0 bg-transparent px-0 shadow-none focus-visible:ring-0"
                />
              </div>
            </div>
          </div>

          {error && (
            <div className="shrink-0 px-3 pt-1 pb-2">
              <Alert variant="destructive" data-testid="ask-user-error" className="rounded-md px-2.5 py-1.5">
                <AlertCircle className="size-3.5 shrink-0" />
                <AlertDescription className="text-xs text-destructive-subtle-foreground">{error}</AlertDescription>
              </Alert>
            </div>
          )}

          <div className="flex shrink-0 items-center justify-between gap-2 px-3.5 pt-1 pb-2.5">
            <span data-testid="ask-user-hint" className="min-w-0 truncate text-xs text-muted-foreground">
              {isLast && unanswered > 0 ? `还有 ${unanswered} 题未作答或跳过` : draft.skipped ? '本题已跳过' : '按数字键选择，Enter 继续'}
            </span>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="ask-user-skip"
                disabled={busy !== null}
                onClick={skip}
                className="h-7 rounded-md px-2.5 text-xs"
              >
                跳过
              </Button>
              {isLast ? (
                <Button
                  type="button"
                  size="sm"
                  ref={submitBtnRef}
                  data-testid="ask-user-submit-btn"
                  disabled={unanswered > 0 || busy !== null}
                  onClick={() => void runAction('submit', '提交回答失败，请重试', () => onSubmit(toAskUserAnswers(drafts, count)))}
                  className="h-7 rounded-md px-3 text-xs"
                >
                  {busy === 'submit' ? (
                    <>
                      <Loader2 className="size-3.5 animate-spin" />
                      <span>提交中…</span>
                    </>
                  ) : (
                    <>
                      <span>提交回答</span>
                      <CornerDownLeft className="size-3" />
                    </>
                  )}
                </Button>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  data-testid="ask-user-next-btn"
                  disabled={busy !== null}
                  onClick={() => goTo(index + 1)}
                  className="h-7 rounded-md px-3 text-xs"
                >
                  <span>继续</span>
                  <CornerDownLeft className="size-3" />
                </Button>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

export function selectPendingUserAsk(taskId: TaskId | null, attention: readonly AttentionItem[] | undefined) {
  const item = attentionGates(attention)
    .toSorted((a, b) => a.id - b.id)
    .find((gate) => gate.taskId === taskId && gate.status === 'pending' && gate.lane === 'decision' && gate.detail.type === 'ask_user');
  return item?.detail.type === 'ask_user'
    ? { id: item.id, taskId: item.taskId, fromSnapshot: item.fromSnapshot, payload: item.detail }
    : null;
}

export function AskUserPanel() {
  const { answerAskUser, pauseAskUserTimeout, cancelAskUser } = useSwarmActions();
  const snapshot = useSwarmSelector((s) => s.snapshot);
  const [doneKeys, setDoneKeys] = useState<ReadonlySet<string>>(() => new Set());
  const pending = selectPendingUserAsk(snapshot?.task.id ?? null, snapshot?.attention);
  if (!pending) return null;
  const { id, taskId, fromSnapshot, payload } = pending;
  const key = `${taskId}:${id}`;
  if (doneKeys.has(key)) return null;
  const markDone = () => setDoneKeys((prev) => new Set(prev).add(key));
  return (
    <div data-testid="composer-ask-user" className="flex max-h-[min(65%,36rem)] min-h-0 shrink flex-col bg-background px-6 pt-2 pb-0.5">
      <AskUserWizard
        key={key}
        payload={payload}
        askerHandle={fromSnapshot?.handle ?? payload.askerHandle}
        onPauseTimeout={() => pauseAskUserTimeout(taskId, id)}
        onSubmit={async (answers) => {
          requestTimelineScrollToBottom(taskId);
          await answerAskUser(taskId, id, answers);
          markDone();
        }}
        onCancel={async () => {
          await cancelAskUser(taskId, id);
          markDone();
        }}
      />
    </div>
  );
}
