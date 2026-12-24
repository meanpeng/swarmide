import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, Loader2, Pencil, Square, X } from '@/lib/icons';
import { BACKEND_LABEL } from '@swarmide/shared';
import {
  Button,
  ListGroup,
  Progress,
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/components/ui';
import { getSeatSession, useSwarmActions } from '../store/SwarmContext';
import { useShallowSwarm } from './useShallowSelector';
import {
  BackendIcon,
  SeatAvatar,
  formatEffortLabel,
  formatModelShortName,
  formatPermissionLabel,
  formatRuntimeLabel,
} from '../lib/avatars';
import { backgroundLabel, formatContextUsage } from '../lib/metricsFormat';
import { liveIntegrationWorktree } from '../lib/workspaceRoots';
import { MarkdownContent } from './MarkdownContent';
import { ModelPicker } from './ModelPicker';
import { CompactButton } from './CompactButton';
import { SeatRecoveryBanner, isRecoverableSeatFailure } from './cards/SeatRecoveryBanner';
import { SeatEnvironmentRow } from './SeatEnvironmentRow';
import { SandboxBadge } from './SandboxBadge';
import { TaskAllowlistSection } from './TaskAllowlistSection';
import { SeatExperienceSection } from './experience/SeatExperienceSection';
import { errorMessage } from './shared';
import { EphemeralTag } from './EphemeralTag';

/** One line of the member's setup: what it is on the left, its value on the right. */
function Fact({ label, note, children }: { label: string; note?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex min-h-11 flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3.5 py-1.5">
      <span className="text-muted-foreground">
        {label}
        {note && <span className="ml-2 text-xs text-info-subtle-foreground">{note}</span>}
      </span>
      <span className="flex flex-wrap items-center gap-1.5">{children}</span>
    </div>
  );
}

export function SeatDrawer() {
  const {
    setDrawerSeatId,
    setFocusSeatId,
    stageSeatModel,
    setSeatModel,
    retrySeat,
    renameSeat,
    interruptSeat,
    compactSeat,
    resetSeatSession,
  } = useSwarmActions();
  const { snapshot, modelLists, pendingSeatModels, drawerSeatId } = useShallowSwarm((s) => ({
    snapshot: s.snapshot,
    modelLists: s.modelLists,
    pendingSeatModels: s.pendingSeatModels,
    drawerSeatId: s.drawerSeatId,
  }));

  const [contextBusy, setContextBusy] = useState<'compact' | 'reset' | null>(null);
  const [contextError, setContextError] = useState<string | null>(null);
  const [confirmingReset, setConfirmingReset] = useState(false);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  const [renameBusy, setRenameBusy] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);

  const prevDrawerSeatIdRef = useRef<string | null>(null);
  const returnFocusElRef = useRef<HTMLElement | null>(null);
  if (drawerSeatId && !prevDrawerSeatIdRef.current && typeof document !== 'undefined') {
    const active = document.activeElement;
    returnFocusElRef.current = active instanceof HTMLElement && active !== document.body ? active : null;
  }

  useEffect(() => {
    const wasOpen = Boolean(prevDrawerSeatIdRef.current);
    prevDrawerSeatIdRef.current = drawerSeatId;
    setRenaming(false);
    setRenameError(null);
    setConfirmingReset(false);
    if (wasOpen && !drawerSeatId) {
      const target = returnFocusElRef.current;
      returnFocusElRef.current = null;
      if (target?.isConnected) target.focus();
    }
  }, [drawerSeatId]);

  const seat = drawerSeatId && snapshot ? (snapshot.seats.find((s) => s.id === drawerSeatId) ?? null) : null;
  if (!seat) return <Sheet open={false} onOpenChange={() => undefined} />;

  const session = getSeatSession(snapshot, seat);
  const ctx = formatContextUsage(session?.context ?? null);
  const rt = formatRuntimeLabel(seat.runtime);
  const background = seat.runtime === 'idle' ? snapshot?.activity.background[seat.id] : 0;
  const compacting = Boolean(snapshot?.activity.compacting[seat.id]);
  const contextPct = session?.context?.fraction != null ? Math.min(100, Math.round(session.context.fraction * 100)) : 0;
  const isRunning = seat.runtime === 'running';
  const displayedModel = pendingSeatModels[seat.id] ?? seat.model;
  const seatWorktree =
    seat.worktree ?? (seat.role === 'lead' && snapshot?.task.isolatedWorktree ? liveIntegrationWorktree(snapshot) : null);

  const runContextAction = async (kind: 'compact' | 'reset') => {
    if (contextBusy) return;
    setContextBusy(kind);
    setContextError(null);
    try {
      await (kind === 'compact' ? compactSeat(seat.id) : resetSeatSession(seat.id));
    } catch (err) {
      setContextError(errorMessage(err));
    } finally {
      setContextBusy(null);
    }
  };

  const submitRename = async () => {
    if (renameBusy) return;
    const trimmed = renameDraft.trim();
    if (!trimmed) {
      setRenameError('成员名不能为空');
      return;
    }
    if (trimmed === seat.handle) {
      setRenaming(false);
      setRenameError(null);
      return;
    }
    setRenameBusy(true);
    setRenameError(null);
    try {
      await renameSeat(seat.id, trimmed);
      setRenaming(false);
    } catch (err) {
      setRenameError(errorMessage(err));
    } finally {
      setRenameBusy(false);
    }
  };

  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) setDrawerSeatId(null);
      }}
    >
      <SheetContent
        side="right"
        showCloseButton={false}
        aria-label={`@${seat.handle} 成员配置与诊断`}
        aria-labelledby={undefined}
        data-testid="seat-drawer"
        onEscapeKeyDown={(e) => {
          if (renaming && (e.isComposing || e.keyCode === 229)) e.preventDefault();
        }}
        onCloseAutoFocus={(e) => {
          const t = returnFocusElRef.current;
          returnFocusElRef.current = null;
          if (t?.isConnected) {
            e.preventDefault();
            t.focus();
          }
        }}
        className="w-[440px] max-w-[92vw] sm:max-w-[440px]"
      >
        <SheetHeader className="flex-row items-start justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <SeatAvatar handle={seat.handle} size={40} runtime={seat.runtime} />
            <div className="min-w-0">
              {renaming ? (
                <div className="space-y-1">
                  <div className="flex items-center gap-1">
                    <input
                      type="text"
                      value={renameDraft}
                      onChange={(e) => setRenameDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void submitRename();
                        } else if (e.key === 'Escape') {
                          setRenaming(false);
                          setRenameError(null);
                        }
                      }}
                      disabled={renameBusy}
                      maxLength={40}
                      autoFocus
                      aria-label="新成员名称"
                      data-testid="seat-rename-input"
                      className="h-7 w-40 rounded-md border border-border bg-background px-2 text-sm text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      disabled={renameBusy}
                      aria-label="保存成员名称"
                      data-testid="seat-rename-save"
                      onClick={() => void submitRename()}
                      className="size-7 text-foreground"
                    >
                      {renameBusy ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      disabled={renameBusy}
                      aria-label="取消重命名"
                      onClick={() => {
                        setRenaming(false);
                        setRenameError(null);
                      }}
                      className="size-7 text-muted-foreground"
                    >
                      <X className="size-3.5" />
                    </Button>
                  </div>
                  {renameError && (
                    <div className="text-xs text-destructive" role="alert">
                      {renameError}
                    </div>
                  )}
                </div>
              ) : (
                <div className="flex items-center gap-1.5">
                  <SheetTitle className="truncate">@{seat.handle}</SheetTitle>
                  {seat.ephemeral && <EphemeralTag />}
                  {seat.lifecycle !== 'dismissed' && snapshot?.task.status !== 'archived' && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label="重命名成员"
                      title="原位重命名成员"
                      data-testid="seat-rename-btn"
                      onClick={() => {
                        setRenameDraft(seat.handle);
                        setRenameError(null);
                        setRenaming(true);
                      }}
                      className="size-6 shrink-0 text-muted-foreground hover:text-foreground"
                    >
                      <Pencil className="size-3" />
                    </Button>
                  )}
                </div>
              )}
              <SheetDescription className="mt-0.5 flex items-center gap-1.5 text-xs">
                <span aria-hidden="true" className={`size-1.5 rounded-full ${background ? 'bg-success' : rt.dotClass}`} />
                {compacting ? '正在压缩上下文' : background ? backgroundLabel(background) : rt.text}
              </SheetDescription>
            </div>
          </div>
          <SheetClose asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="关闭成员配置面板"
              className="shrink-0 text-muted-foreground hover:text-foreground"
            >
              <X className="size-4" />
            </Button>
          </SheetClose>
        </SheetHeader>

        <div className="flex-1 space-y-6 overflow-y-auto px-5 py-4">
          {isRecoverableSeatFailure(seat) && (
            <SeatRecoveryBanner
              seat={seat}
              compact
              modelLists={modelLists}
              onRetry={(s) => retrySeat(s.taskId, s.id)}
              onSelectModel={(s, nextModel) => setSeatModel(s.id, nextModel)}
            />
          )}

          <section data-testid="seat-drawer-charter" aria-label="成员职责" className="text-ui leading-relaxed text-foreground">
            <MarkdownContent
              content={
                seat.role === 'lead' ? seat.charter.responsibility.replace(/^任务主理(?=[:：]|$)/, '任务主控') : seat.charter.responsibility
              }
              compact
              preserveLineBreaks
            />
          </section>

          <ListGroup data-testid="seat-drawer-config" className="text-ui">
            <Fact label="模型" note={pendingSeatModels[seat.id] && '发送新消息时切换'}>
              {modelLists.length > 0 && !isRunning ? (
                <ModelPicker
                  value={displayedModel}
                  modelLists={modelLists}
                  open={modelPickerOpen}
                  onOpenChange={setModelPickerOpen}
                  onChange={(m) => {
                    setModelPickerOpen(false);
                    stageSeatModel(seat.id, m);
                  }}
                />
              ) : (
                <span className="inline-flex items-center gap-1.5" title={BACKEND_LABEL[displayedModel.backend]}>
                  <BackendIcon backend={displayedModel.backend} size={12} />
                  {formatModelShortName(displayedModel.modelId)}
                  {displayedModel.effort && <span className="text-muted-foreground">{formatEffortLabel(displayedModel.effort)}</span>}
                </span>
              )}
            </Fact>
            <Fact label="权限">
              <span className={seat.permission === 'full_access' ? 'text-destructive-subtle-foreground' : undefined}>
                {seat.access === 'read' ? '只读岗' : '写入岗'}，{formatPermissionLabel(seat.permission)}
              </span>
              <SandboxBadge backend={seat.model.backend} permission={seat.permission} />
            </Fact>
            <div data-testid="seat-drawer-context" className="space-y-2.5 px-3.5 py-3">
              <div className="flex items-center justify-between gap-3">
                <span className="text-muted-foreground">上下文</span>
                <span className="tabular-nums">
                  {ctx.headline} <span className="text-muted-foreground">{ctx.detail}</span>
                </span>
              </div>
              <Progress
                value={contextPct}
                className="h-1 bg-border"
                indicatorClassName={contextPct >= 85 ? 'bg-destructive' : contextPct >= 65 ? 'bg-warning' : 'bg-primary'}
              />
              {confirmingReset ? (
                <div role="group" aria-label="确认重置上下文" className="space-y-2">
                  <p className="text-xs text-muted-foreground">
                    @{seat.handle} 会忘掉之前的对话，下一条消息从全新会话开始。代码改动不受影响，重置后不能撤销。
                  </p>
                  <div className="flex justify-end gap-1.5">
                    <Button type="button" variant="ghost" size="sm" autoFocus onClick={() => setConfirmingReset(false)}>
                      取消
                    </Button>
                    <Button
                      type="button"
                      variant="destructive"
                      size="sm"
                      disabled={isRunning || compacting || contextBusy !== null}
                      data-testid="seat-drawer-reset-confirm"
                      onClick={() => {
                        setConfirmingReset(false);
                        void runContextAction('reset');
                      }}
                    >
                      确认重置
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="flex justify-end gap-1.5">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={isRunning || compacting || contextBusy !== null}
                    data-testid="seat-drawer-reset-btn"
                    onClick={() => setConfirmingReset(true)}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    {contextBusy === 'reset' && <Loader2 className="size-3 animate-spin" />}
                    重置
                  </Button>
                  <CompactButton
                    seatId={seat.id}
                    requesting={contextBusy === 'compact'}
                    disabled={isRunning || contextBusy !== null}
                    testId="seat-drawer-compact-btn"
                    onClick={() => void runContextAction('compact')}
                  />
                </div>
              )}
              {contextError && (
                <p role="alert" className="text-xs text-destructive-subtle-foreground">
                  {contextError}
                </p>
              )}
            </div>
            {seatWorktree && (
              <div data-testid="seat-drawer-worktree" className="space-y-1 px-3.5 py-3">
                <div className="flex items-center justify-between gap-3">
                  <span className="shrink-0 text-muted-foreground">分支</span>
                  <span className="truncate" title={`${seatWorktree.branch}\n${seatWorktree.path}`}>
                    {seatWorktree.branch}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
                  <span className={seatWorktree.dirty ? 'text-warning-subtle-foreground' : undefined}>
                    {seatWorktree.dirty ? '有未提交的改动' : '没有未提交的改动'}
                  </span>
                  <span className="font-mono">
                    {seatWorktree.baseSha.slice(0, 7)}
                    {seatWorktree.headSha && seatWorktree.headSha !== seatWorktree.baseSha && ` → ${seatWorktree.headSha.slice(0, 7)}`}
                  </span>
                </div>
              </div>
            )}
            {(seat.worktree || seat.role === 'lead') && seat.lifecycle === 'active' && (
              <SeatEnvironmentRow taskId={seat.taskId} seatId={seat.id} busy={isRunning} />
            )}
          </ListGroup>

          <SeatExperienceSection seat={seat} />
          <TaskAllowlistSection seatId={seat.id} />
        </div>

        <SheetFooter className="justify-between">
          <Button
            type="button"
            size="sm"
            data-testid="seat-drawer-focus-btn"
            onClick={() => {
              returnFocusElRef.current = null;
              setFocusSeatId(seat.id);
              setDrawerSeatId(null);
            }}
          >
            只看与 TA 的对话
          </Button>
          {isRunning && (
            <Button
              type="button"
              variant="destructive"
              size="sm"
              data-testid="seat-drawer-interrupt-btn"
              onClick={() => void interruptSeat(seat.id)}
            >
              <Square className="size-3 fill-current" />
              中断回合
            </Button>
          )}
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
