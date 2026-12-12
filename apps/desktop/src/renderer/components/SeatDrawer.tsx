import { useEffect, useRef, useState } from 'react';
import { Check, FolderGit2, GitBranch, GitCommitHorizontal, Loader2, Minimize2, Pencil, RotateCcw, Shield, Square, X } from 'lucide-react';
import { BACKEND_LABEL } from '@swarmide/shared';
import {
  Badge,
  Button,
  Progress,
  Separator,
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  SectionLabel,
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
import { formatContextUsage } from '../lib/metricsFormat';
import { MarkdownContent } from './MarkdownContent';
import { ModelPicker } from './ModelPicker';
import { SeatRecoveryBanner, isRecoverableSeatFailure } from './cards/SeatRecoveryBanner';
import { SandboxBadge } from './SandboxBadge';
import { TaskAllowlistSection } from './TaskAllowlistSection';
import { SeatExperienceSection } from './experience/SeatExperienceSection';
import { errorMessage } from './shared';
import { EphemeralTag } from './EphemeralTag';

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
  const contextPct = session?.context?.fraction != null ? Math.min(100, Math.round(session.context.fraction * 100)) : 0;
  const isRunning = seat.runtime === 'running';
  const displayedModel = pendingSeatModels[seat.id] ?? seat.model;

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
            <SeatAvatar handle={seat.handle} size={32} runtime={seat.runtime} />
            <div className="min-w-0">
              {renaming ? (
                <div className="space-y-1">
                  <div className="flex items-center gap-1">
                    <input
                      type="text"
                      value={renameDraft}
                      onChange={(e) => setRenameDraft(e.target.value)}
                      onKeyDown={(e) => {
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
                    <div className="text-2xs text-destructive" role="alert">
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
                  <span
                    className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-2xs font-medium ${rt.badgeClass}`}
                  >
                    <span className={`size-1.5 rounded-full ${rt.dotClass}`} />
                    {rt.text}
                  </span>
                </div>
              )}
              <SheetDescription className="mt-0.5 flex items-center gap-1.5 text-xs">
                <BackendIcon backend={seat.model.backend} size={12} />
                <span className="truncate">
                  {formatModelShortName(seat.model.modelId)}
                  {seat.model.effort ? ` (${formatEffortLabel(seat.model.effort)})` : ''} · {BACKEND_LABEL[seat.model.backend]}
                </span>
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

        <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
          {isRecoverableSeatFailure(seat) && (
            <SeatRecoveryBanner
              seat={seat}
              compact
              modelLists={modelLists}
              onRetry={(s) => retrySeat(s.taskId, s.id)}
              onSelectModel={(s, nextModel) => setSeatModel(s.id, nextModel)}
            />
          )}

          <section className="space-y-1.5" data-testid="seat-drawer-charter">
            <SectionLabel>成员职责</SectionLabel>
            <div className="rounded-xl border border-border bg-surface px-3 py-2.5 text-ui leading-relaxed text-foreground">
              <MarkdownContent
                content={
                  seat.role === 'lead'
                    ? seat.charter.responsibility.replace(/^任务主理(?=[:：]|$)/, '任务主控')
                    : seat.charter.responsibility
                }
                compact
                preserveLineBreaks
              />
            </div>
          </section>

          <section className="space-y-2.5" data-testid="seat-drawer-config">
            <SectionLabel>模型与权限配置</SectionLabel>
            <div className="space-y-3 rounded-xl border border-border bg-card p-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex flex-col gap-0.5">
                  <span className="text-xs text-muted-foreground">当前模型</span>
                  {pendingSeatModels[seat.id] && <span className="text-2xs text-info-subtle-foreground">待切换 · 发送新消息时生效</span>}
                </div>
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
                  <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
                    <BackendIcon backend={displayedModel.backend} size={12} />
                    {formatModelShortName(displayedModel.modelId)}
                  </span>
                )}
              </div>
              <Separator />
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Shield className="size-3.5" />
                  权限策略
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant={seat.permission === 'full_access' ? 'destructive' : 'secondary'}>
                    {seat.access === 'read' ? '只读岗' : '写入岗'} · {formatPermissionLabel(seat.permission)}
                  </Badge>
                  <SandboxBadge backend={seat.model.backend} permission={seat.permission} />
                </div>
              </div>
            </div>
          </section>

          <section className="space-y-2.5" data-testid="seat-drawer-context">
            <div className="flex items-center justify-between gap-2">
              <SectionLabel as="span">上下文用量</SectionLabel>
              <span className="text-xs font-medium tabular-nums text-foreground">
                {ctx.headline} <span className="font-normal text-muted-foreground">({ctx.detail})</span>
              </span>
            </div>
            <div className="space-y-3 rounded-xl border border-border bg-card p-3">
              <Progress
                value={contextPct}
                indicatorClassName={contextPct >= 85 ? 'bg-destructive' : contextPct >= 65 ? 'bg-warning' : 'bg-primary'}
              />
              <div className="flex flex-wrap items-center justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={isRunning || contextBusy !== null}
                  data-testid="seat-drawer-compact-btn"
                  onClick={() => void runContextAction('compact')}
                >
                  {contextBusy === 'compact' ? <Loader2 className="size-3 animate-spin" /> : <Minimize2 className="size-3" />}压缩上下文
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={isRunning || contextBusy !== null}
                  data-testid="seat-drawer-reset-btn"
                  onClick={() => void runContextAction('reset')}
                  className="text-muted-foreground hover:border-destructive-line hover:text-destructive-subtle-foreground"
                >
                  {contextBusy === 'reset' ? <Loader2 className="size-3 animate-spin" /> : <RotateCcw className="size-3" />}重置上下文
                </Button>
              </div>
              {contextError && (
                <p role="alert" className="text-2xs text-destructive-subtle-foreground">
                  {contextError}
                </p>
              )}
            </div>
          </section>

          {seat.worktree && (
            <section className="space-y-2" data-testid="seat-drawer-worktree">
              <div className="flex items-center justify-between gap-2">
                <SectionLabel as="span">工作树状态</SectionLabel>
                <div className="flex items-center gap-1.5">
                  <Badge variant={seat.worktree.dirty ? 'warning' : 'success'}>
                    {seat.worktree.dirty ? '存在未提交改动' : '工作树干净'}
                  </Badge>
                  {seat.worktree.headSha && seat.worktree.headSha !== seat.worktree.baseSha && (
                    <Badge variant="info" className="font-mono">
                      HEAD {seat.worktree.headSha.slice(0, 7)}
                    </Badge>
                  )}
                </div>
              </div>
              <div className="space-y-1.5 rounded-xl border border-border bg-card p-3 font-mono text-xs text-foreground">
                <div className="flex items-center gap-2">
                  <GitBranch className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate" title={seat.worktree.branch}>
                    {seat.worktree.branch}
                  </span>
                </div>
                <div className="flex items-center gap-2 text-muted-foreground">
                  <GitCommitHorizontal className="size-3.5 shrink-0" />
                  <span>基线 {seat.worktree.baseSha.slice(0, 7)}</span>
                </div>
                <div className="flex items-center gap-2 text-muted-foreground">
                  <FolderGit2 className="size-3.5 shrink-0" />
                  <span className="truncate text-2xs" title={seat.worktree.path}>
                    {seat.worktree.path}
                  </span>
                </div>
              </div>
            </section>
          )}

          <Separator />
          <SeatExperienceSection seat={seat} />
          <Separator />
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
            切入聚焦对话视角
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
