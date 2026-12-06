import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, CornerDownLeft, HelpCircle, Loader2, PauseCircle, Timer, X } from 'lucide-react';
import {
  isRecommendedLabel, parseGatePayload, recommendedOptionIndex,
  type AskUserGatePayload, type AskUserQuestion, type AskUserQuestionAnswer, type BoardEvent, type BoardSeq, type TaskId,
} from '@swarmide/shared';
import { Alert, AlertDescription, Badge, Button, Input } from '@/components/ui';
import { cn } from '@/lib/utils';
import { useSwarmActions } from '../../store/SwarmContext';
import { useShallowSwarm } from '../useShallowSelector';
import { MarkdownContent } from '../MarkdownContent';
import { askUserQuestionsOf } from './AskUserCard';

interface DraftAnswer { selected: string[]; custom: string; skipped: boolean; }
const EMPTY_DRAFT: DraftAnswer = { selected: [], custom: '', skipped: false };

const RECOMMENDED_PREFIX = /^\s*(?:\(\s*recommended\s*\)|（\s*推荐\s*）|\(\s*推荐\s*\)|（\s*recommended\s*）)\s*/i;
const displayLabel = (option: string) => (isRecommendedLabel(option) ? option.replace(RECOMMENDED_PREFIX, '') || option : option);

const isAnswered = (d: DraftAnswer | undefined) => Boolean(d && (d.skipped || d.selected.length > 0 || d.custom.trim()));

export function toAskUserAnswers(drafts: readonly DraftAnswer[], count: number): AskUserQuestionAnswer[] {
  return Array.from({ length: count }, (_, questionIndex) => {
    const d = drafts[questionIndex] ?? EMPTY_DRAFT;
    const custom = d.custom.trim();
    if (d.skipped || (!d.selected.length && !custom)) return { questionIndex, selectedOptions: [], skipped: true };
    return { questionIndex, selectedOptions: [...d.selected], ...(custom ? { customText: custom } : {}) };
  });
}

/** 仅当推荐项有明确依据（显式下标/推荐前缀），或超时会按它自动采纳时才标记，避免把普通首项误标为推荐。 */
function recommendedIndexFor(q: AskUserQuestion, timed: boolean): number | null {
  const idx = recommendedOptionIndex(q);
  if (idx === null) return null;
  const explicit = typeof q.recommendedIndex === 'number' || isRecommendedLabel(q.options[idx] ?? '');
  return explicit || timed ? idx : null;
}

const formatClock = (ms: number) => {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
};

function CountdownBadge({ autoResolveAt, paused }: { autoResolveAt: number | null | undefined; paused: boolean }) {
  const [now, setNow] = useState(() => Date.now());
  const running = !paused && typeof autoResolveAt === 'number';
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [running, autoResolveAt]);
  if (paused) {
    return (
      <Badge data-testid="ask-user-countdown" data-state="paused" variant="muted" className="shrink-0 gap-1 tabular-nums">
        <PauseCircle className="size-3" /><span>已暂停自动提交</span>
      </Badge>
    );
  }
  if (!running) return null;
  const remaining = autoResolveAt - now;
  return (
    <Badge data-testid="ask-user-countdown" data-state="running" variant="warning" className="shrink-0 gap-1 tabular-nums">
      <Timer className="size-3" /><span>{remaining > 0 ? `${formatClock(remaining)} 后按推荐继续` : '即将按推荐继续'}</span>
    </Badge>
  );
}

export interface AskUserWizardProps {
  payload: AskUserGatePayload;
  askerHandle?: string;
  /** 用户首次在面板中作答（点选/切题/跳过/输入）时触发；面板保证每个提问最多调用一次。 */
  onPauseTimeout?: () => Promise<void> | void;
  onSubmit: (answers: AskUserQuestionAnswer[]) => Promise<void> | void;
  onCancel: () => Promise<void> | void;
}

/** 输入框上方的向导式问答面板：逐题作答、可来回切题，最后一题必须手动提交。 */
export function AskUserWizard({ payload, askerHandle, onPauseTimeout, onSubmit, onCancel }: AskUserWizardProps) {
  const questions = useMemo(() => askUserQuestionsOf(payload), [payload]);
  const count = questions.length;
  const [index, setIndex] = useState(0);
  const [drafts, setDrafts] = useState<DraftAnswer[]>(() => questions.map(() => EMPTY_DRAFT));
  const [collapsed, setCollapsed] = useState(false);
  const [busy, setBusy] = useState<'submit' | 'cancel' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pausedLocally, setPausedLocally] = useState(false);
  const busyRef = useRef(false);
  const pauseSentRef = useRef(false);
  const otherInputRef = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => { if (bodyRef.current) bodyRef.current.scrollTop = 0; }, [index]);

  const timed = typeof payload.autoResolveAt === 'number' || payload.timeoutPaused === true;
  const paused = payload.timeoutPaused === true || pausedLocally;
  const q = questions[Math.min(index, count - 1)]!;
  const draft = drafts[index] ?? EMPTY_DRAFT;
  const isLast = index >= count - 1;
  const unanswered = drafts.slice(0, count).reduce((n, d) => n + (isAnswered(d) ? 0 : 1), 0) + Math.max(0, count - drafts.length);
  const canSubmit = unanswered === 0 && busy === null;
  const recIdx = recommendedIndexFor(q, timed);
  const displayHandle = askerHandle || payload.askerHandle || payload.seatHandle || '主控';

  const markInteracted = useCallback(() => {
    if (pauseSentRef.current || typeof payload.autoResolveAt !== 'number' || payload.timeoutPaused) return;
    pauseSentRef.current = true;
    setPausedLocally(true);
    void Promise.resolve(onPauseTimeout?.()).catch(() => { pauseSentRef.current = false; setPausedLocally(false); });
  }, [onPauseTimeout, payload.autoResolveAt, payload.timeoutPaused]);

  const updateDraft = (i: number, fn: (d: DraftAnswer) => DraftAnswer) =>
    setDrafts((prev) => { const next = [...prev]; next[i] = fn(prev[i] ?? EMPTY_DRAFT); return next; });

  const goTo = useCallback((next: number) => {
    if (next < 0 || next >= count) return;
    markInteracted();
    setError(null);
    setIndex(next);
  }, [count, markInteracted]);

  const pickOption = (option: string) => {
    if (busy) return;
    markInteracted();
    setError(null);
    if (q.multiSelect) {
      updateDraft(index, (d) => ({ ...d, skipped: false, selected: d.selected.includes(option) ? d.selected.filter((o) => o !== option) : [...d.selected, option] }));
      return;
    }
    // 单选：选项与自定义回答互斥；非末题选中后直接进入下一题，末题停留等待手动提交。
    updateDraft(index, () => ({ selected: [option], custom: '', skipped: false }));
    if (!isLast) setIndex(index + 1);
  };

  const setCustom = (text: string) => {
    markInteracted();
    setError(null);
    updateDraft(index, (d) => ({ ...d, skipped: false, custom: text, selected: !q.multiSelect && text.trim() ? [] : d.selected }));
  };

  const skip = () => {
    if (busy) return;
    markInteracted();
    setError(null);
    updateDraft(index, () => ({ selected: [], custom: '', skipped: true }));
    if (!isLast) setIndex(index + 1);
  };

  const submit = async () => {
    if (busyRef.current || unanswered > 0) return;
    busyRef.current = true; setBusy('submit'); setError(null);
    try {
      await onSubmit(toAskUserAnswers(drafts, count));
    } catch (err) {
      setError((err instanceof Error ? err.message : String(err)) || '提交回答失败，请重试');
    } finally { busyRef.current = false; setBusy(null); }
  };

  const submitBtnRef = useRef<HTMLButtonElement>(null);
  /** 键盘「继续」：非末题进入下一题；末题只把焦点移到「提交回答」，最终提交必须由用户激活该按钮。 */
  const advance = () => {
    if (busy) return;
    if (!isLast) goTo(index + 1);
    else submitBtnRef.current?.focus();
  };

  const cancel = async () => {
    if (busyRef.current) return;
    busyRef.current = true; setBusy('cancel'); setError(null);
    try {
      await onCancel();
    } catch (err) {
      setError((err instanceof Error ? err.message : String(err)) || '关闭提问失败，请重试');
    } finally { busyRef.current = false; setBusy(null); }
  };

  // 键盘：仅在焦点未落在任何控件（页面空白处）或面板内非输入元素时生效：1~9 选项、Enter 继续、←/→ 切题。
  // 焦点在面板外的按钮/输入框/主输入框/浮层时一律放行，不抢占它们的默认行为。
  const keyHandlerRef = useRef<(e: KeyboardEvent) => void>(() => {});
  keyHandlerRef.current = (e: KeyboardEvent) => {
    if (collapsed || busy || e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
    const target = e.target as HTMLElement | null;
    const idle = !target || target === document.body || target === document.documentElement;
    if (!idle && !rootRef.current?.contains(target)) return;
    if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
    if (e.key === 'ArrowLeft') { e.preventDefault(); goTo(index - 1); return; }
    if (e.key === 'ArrowRight') { e.preventDefault(); goTo(index + 1); return; }
    if (e.key === 'Enter') {
      // 面板内按钮/链接由自身原生激活（含「提交回答」），不在这里拦截。
      if (target?.closest('button, a')) return;
      e.preventDefault(); advance(); return;
    }
    if (/^[1-9]$/.test(e.key)) {
      const n = Number(e.key) - 1;
      if (n < q.options.length) { e.preventDefault(); pickOption(q.options[n]!); }
      else if (n === q.options.length) { e.preventDefault(); otherInputRef.current?.focus(); }
    }
  };
  useEffect(() => {
    const listener = (e: KeyboardEvent) => keyHandlerRef.current(e);
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, []);

  const closeButton = (
    <Button
      type="button" variant="ghost" size="icon-sm" data-testid="ask-user-close"
      aria-label="关闭提问并暂停任务" title="关闭提问并暂停任务" disabled={busy !== null}
      onClick={() => void cancel()} className="size-6 shrink-0 rounded-sm text-muted-foreground hover:text-foreground"
    >
      {busy === 'cancel' ? <Loader2 className="size-3.5 animate-spin" /> : <X className="size-3.5" />}
    </Button>
  );
  const switcher = count > 1 && (
    <div data-testid="ask-user-switcher" className="flex shrink-0 items-center gap-0.5 text-2xs text-muted-foreground tabular-nums">
      <Button type="button" variant="ghost" size="icon-sm" aria-label="上一题" disabled={index === 0 || busy !== null} onClick={() => goTo(index - 1)} className="size-6 rounded-sm">
        <ChevronLeft className="size-3.5" />
      </Button>
      <span data-testid="ask-user-progress">{index + 1}/{count}</span>
      <Button type="button" variant="ghost" size="icon-sm" aria-label="下一题" disabled={isLast || busy !== null} onClick={() => goTo(index + 1)} className="size-6 rounded-sm">
        <ChevronRight className="size-3.5" />
      </Button>
    </div>
  );

  return (
    <div ref={rootRef} data-testid="ask-user-panel" data-collapsed={collapsed} className="mx-auto flex max-h-full w-full max-w-[780px] min-h-0 flex-col overflow-hidden rounded-2xl border border-info/30 bg-card shadow-md">
      {collapsed ? (
        <div className="flex items-center gap-2 px-3.5 py-1.5">
          <HelpCircle className="size-3.5 shrink-0 text-info-subtle-foreground" />
          <span className="shrink-0 text-xs font-medium text-foreground">@{displayHandle} 待你回答</span>
          <div className="min-w-0 flex-1 truncate text-xs text-muted-foreground"><MarkdownContent content={q.question} inline interactiveLinks={false} /></div>
          <CountdownBadge autoResolveAt={payload.autoResolveAt} paused={paused} />
          {count > 1 && <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">{index + 1}/{count}</span>}
          <Button type="button" variant="ghost" size="icon-sm" aria-label="展开问答" data-testid="ask-user-toggle" onClick={() => setCollapsed(false)} className="size-6 shrink-0 rounded-sm">
            <ChevronUp className="size-3.5" />
          </Button>
          {closeButton}
        </div>
      ) : (
        <>
          {/* 顶栏固定；题干与选项放进弹性滚动区，按聊天区实际剩余高度收缩（含打开内置终端时），保证底栏操作始终可达。 */}
          <div className="flex shrink-0 items-center gap-2 px-3.5 pt-2 pb-1">
            <HelpCircle className="size-4 shrink-0 text-info-subtle-foreground" />
            <div className="min-w-0 flex-1 truncate text-2xs text-muted-foreground">@{displayHandle} 向你提问{q.multiSelect ? ' · 可多选' : ''}</div>
            <div className="flex shrink-0 items-center gap-1">
              <CountdownBadge autoResolveAt={payload.autoResolveAt} paused={paused} />
              {switcher}
              <Button type="button" variant="ghost" size="icon-sm" aria-label="收起问答" data-testid="ask-user-toggle" onClick={() => setCollapsed(true)} className="size-6 shrink-0 rounded-sm">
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
                      'flex w-full cursor-pointer items-center gap-2.5 rounded-lg border px-2.5 py-1.5 text-left text-ui transition-colors disabled:cursor-not-allowed disabled:opacity-60',
                      selected ? 'border-info bg-info/10 text-foreground' : 'border-transparent bg-muted/40 text-foreground hover:border-info/30 hover:bg-info/5',
                    )}
                  >
                    <span className={cn(
                      'flex size-5 shrink-0 items-center justify-center rounded-md text-2xs font-semibold tabular-nums',
                      selected ? 'bg-info text-info-foreground' : 'bg-background text-muted-foreground ring-1 ring-border',
                    )}>{i + 1}</span>
                    <span className="min-w-0 flex-1 break-words"><MarkdownContent content={displayLabel(option)} inline interactiveLinks={false} /></span>
                    {i === recIdx && <Badge data-testid="ask-user-recommended" variant="info" className="shrink-0 px-1.5 py-0 text-2xs">Recommended</Badge>}
                  </button>
                );
              })}
              <div
                data-testid="ask-user-other-row"
                onClick={() => otherInputRef.current?.focus()}
                className={cn(
                  'flex w-full items-center gap-2.5 rounded-lg border px-2.5 py-1 text-ui transition-colors',
                  draft.custom.trim() ? 'border-info bg-info/10' : 'border-transparent bg-muted/40 focus-within:border-info/40',
                )}
              >
                <span className="flex size-5 shrink-0 items-center justify-center rounded-md bg-background text-2xs font-semibold text-muted-foreground ring-1 ring-border tabular-nums">{q.options.length + 1}</span>
                <Input
                  ref={otherInputRef}
                  type="text"
                  value={draft.custom}
                  disabled={busy !== null}
                  data-testid="ask-user-custom-input"
                  aria-label="Other（输入自定义回答）"
                  placeholder={q.options.length ? 'Other（输入自定义回答）' : '输入你的回答…'}
                  onFocus={markInteracted}
                  onChange={(e) => setCustom(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); advance(); }
                  }}
                  className="h-7 min-w-0 flex-1 border-0 bg-transparent px-0 shadow-none focus-visible:ring-0"
                />
              </div>
            </div>
          </div>
          {error && (
            <div className="shrink-0 px-3 pt-1 pb-2">
              <Alert variant="destructive" data-testid="ask-user-error" className="rounded-md px-2.5 py-1.5">
                <AlertCircle className="size-3.5 shrink-0" /><AlertDescription className="text-xs text-destructive-subtle-foreground">{error}</AlertDescription>
              </Alert>
            </div>
          )}

          <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border bg-secondary/40 px-3.5 py-1.5">
            <span data-testid="ask-user-hint" className="min-w-0 truncate text-2xs text-muted-foreground">
              {isLast && unanswered > 0 ? `还有 ${unanswered} 题未作答或跳过` : draft.skipped ? '本题已跳过' : '按数字键选择，Enter 继续'}
            </span>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button type="button" variant="ghost" size="sm" data-testid="ask-user-skip" disabled={busy !== null} onClick={skip} className="h-7 rounded-md px-2.5 text-xs">
                跳过
              </Button>
              {isLast ? (
                <Button type="button" size="sm" ref={submitBtnRef} data-testid="ask-user-submit-btn" disabled={!canSubmit} onClick={() => void submit()} className="h-7 rounded-md px-3 text-xs">
                  {busy === 'submit' ? <><Loader2 className="size-3.5 animate-spin" /><span>提交中…</span></> : <><span>提交回答</span><CornerDownLeft className="size-3" /></>}
                </Button>
              ) : (
                <Button type="button" size="sm" data-testid="ask-user-next-btn" disabled={busy !== null} onClick={() => goTo(index + 1)} className="h-7 rounded-md px-3 text-xs">
                  <span>继续</span><CornerDownLeft className="size-3" />
                </Button>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

/** 选出当前任务中最早一条面向用户的待回答 ask_user：优先快照中的权威 gate，缺省时退回已加载事件。 */
export function selectPendingUserAsk(
  taskId: TaskId | null,
  pendingGates: readonly { event: BoardEvent }[] | undefined,
  boardEvents: readonly BoardEvent[],
): { event: BoardEvent; payload: AskUserGatePayload } | null {
  if (!taskId) return null;
  const source = pendingGates ? pendingGates.map((g) => g.event) : boardEvents;
  let best: { event: BoardEvent; payload: AskUserGatePayload } | null = null;
  for (const ev of source) {
    if (ev.taskId !== taskId || ev.kind !== 'gate') continue;
    const gate = parseGatePayload(ev.payload);
    if (gate?.type !== 'ask_user' || gate.status !== 'pending' || gate.decisionOwner === 'lead') continue;
    if (!best || ev.seq < best.event.seq) best = { event: ev, payload: gate };
  }
  return best;
}

/** 挂在主输入框正上方的容器：读取待回答提问并接上内核 RPC。 */
export function AskUserPanel() {
  const { answerAskUser, pauseAskUserTimeout, cancelAskUser } = useSwarmActions();
  const { snapshot, boardEvents } = useShallowSwarm((s) => ({ snapshot: s.snapshot, boardEvents: s.boardEvents }));
  // 提交/关闭成功后立即隐藏，不等快照回推。
  const [doneKeys, setDoneKeys] = useState<ReadonlySet<string>>(() => new Set());
  const taskId = snapshot?.task.id ?? null;
  const pending = selectPendingUserAsk(taskId, snapshot?.pendingDecisionGates, boardEvents);
  if (!pending) return null;
  const { event, payload } = pending;
  const key = `${event.taskId}:${event.seq}`;
  if (doneKeys.has(key)) return null;
  const markDone = () => setDoneKeys((prev) => new Set(prev).add(key));
  const gateSeq = event.seq as BoardSeq;
  const askerHandle = event.fromSnapshot?.handle ?? payload.askerHandle ?? payload.seatHandle;
  return (
    <div data-testid="composer-ask-user" className="flex max-h-[min(65%,36rem)] min-h-0 shrink flex-col bg-background px-6 pt-2 pb-0.5">
      <AskUserWizard
        key={key}
        payload={payload}
        askerHandle={askerHandle}
        onPauseTimeout={() => pauseAskUserTimeout(event.taskId, gateSeq)}
        onSubmit={async (answers) => { await answerAskUser(event.taskId, gateSeq, answers); markDone(); }}
        onCancel={async () => { await cancelAskUser(event.taskId, gateSeq); markDone(); }}
      />
    </div>
  );
}
