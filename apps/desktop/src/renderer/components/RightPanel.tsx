import { useMemo, useState } from 'react';
import { Folder, GitBranch, GitFork, UserMinus, X } from '@/lib/icons';
import type { AssignmentView, EngineSession, QuotaSnapshot, Seat } from '@swarmide/shared';
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Progress,
  SectionLabel,
  EmptyState,
} from '@/components/ui';
import { cn } from '@/lib/utils';
import {
  getActiveSeat,
  getSeatSession,
  useSeatLiveStream,
  useSwarmSelector,
  useSwarmActions,
  type LiveSeatStream,
} from '../store/SwarmContext';
import { useShallowSwarm } from './useShallowSelector';
import { SeatAvatar, formatModelShortName, shortenPath } from '../lib/avatars';
import { liveIntegrationWorktree } from '../lib/workspaceRoots';
import { deriveSeatStatusLine, formatContextUsage, formatTokenRateForRuntime } from '../lib/metricsFormat';
import { MarkdownContent } from './MarkdownContent';
import { WrapUpReceiptCard } from './WrapUpReceiptCard';
import { IdleSeatsGroup } from './IdleSeatsGroup';
import { partitionMemberSeats } from './taskWrapUp';
import { CompactButton, useCompactingSince } from './CompactButton';
import { useIntervalNow } from './shared';
import { EphemeralTag } from './EphemeralTag';
import { StageTrack } from './StageTrack';
import { currentAssignmentOf } from './timeline/mainline';

const CONTEXT_UNKNOWN_HINT = '该后端没有上报上下文窗口大小，所以算不出占用比例；已用量（如有）仍会照实显示。不影响正常使用。';
const COMPACT_DISABLED_HINT = '首个回合结束后才有可压缩的上下文';

function SessionMetrics({ session, running }: { session: EngineSession | null; running: boolean }) {
  const rate = session?.rate ?? null;
  const speed = formatTokenRateForRuntime(rate, running);
  const cache = session?.inputCache;
  const hitRate = cache ? `${Math.round((100 * cache.cachedInputTokens) / cache.inputTokens)}%` : '—';
  const speedTitle = speed?.basisLabel ? `${speed.basisLabel}（含思考与正文生成）` : '生成速度';

  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1 text-xs text-muted-foreground tabular-nums">
      <span data-testid="session-cache-rate" title="当前会话已上报的缓存读取 Token ÷ 对应的输入 Token">
        缓存命中 {hitRate}
      </span>
      {speed && (
        <span data-testid="token-rate-display" title={speedTitle}>
          {speed.text}
        </span>
      )}
    </div>
  );
}

function SeatStatusText({ seat, quotaResetsAt }: { seat: Seat; quotaResetsAt: number | null }) {
  const runningSince = useSwarmSelector((s) => s.liveStreams[seat.id]?.startedAt ?? null);
  const background = useSwarmSelector((s) => s.snapshot?.activity.background[seat.id]);
  const compactingSince = useCompactingSince(seat.id);
  const now = useIntervalNow(compactingSince !== null || (seat.runtime === 'running' && runningSince !== null));
  const line = deriveSeatStatusLine({
    runtime: seat.runtime,
    statusReason: seat.statusReason,
    runningSince,
    now,
    quotaResetsAt,
    background,
    compactingSince,
  });
  const hint =
    seat.runtime !== 'idle' ? seat.statusReason : background === null ? '该后端不上报后台命令，无法确认是否还有命令在运行' : null;
  return (
    <span
      data-testid={`seat-status-${seat.id}`}
      title={hint ?? undefined}
      className={cn('text-xs font-medium tabular-nums truncate', line.toneClass)}
    >
      {line.text}
    </span>
  );
}

const ASSIGNMENT_SUFFIX: Partial<Record<AssignmentView['state'], (round: number) => string>> = {
  verifying: () => ' · 检查中',
  in_review: (r) => (r > 0 ? ` · 第 ${r} 轮审查中` : ' · 审查中'),
  changes_requested: (r) => (r > 0 ? ` · 第 ${r} 轮被退回，待修改` : ' · 待修改'),
  arbitrating: () => ' · 主控仲裁中',
  needs_user: () => ' · 等你决定',
};

export function deriveSeatDoing(seat: Seat, stream: LiveSeatStream | undefined, assignment?: AssignmentView | null): string | null {
  if (assignment) return `${assignment.title.trim()}${ASSIGNMENT_SUFFIX[assignment.state]?.(assignment.reviewRound) ?? ''}`;
  if (seat.runtime === 'running' && stream) {
    const tool = stream.activeTools[stream.activeTools.length - 1];
    const text = tool ? tool.title || tool.name : stream.lastLine?.trim();
    if (text) return text;
  }
  return null;
}

/** Codex pools are accounts, and the seat goes on with the first to recover: no reset time while one still has quota. */
function findQuotaResetAt(quotas: QuotaSnapshot[], seat: Seat): number | null {
  const pools = quotas
    .filter((q) => q.backend === seat.model.backend)
    .map((q) => q.windows.filter((w) => w.status === 'exhausted' && w.resetsAt).map((w) => w.resetsAt as number));
  if (seat.model.backend === 'codex')
    return pools.length && pools.every((p) => p.length) ? Math.min(...pools.map((p) => Math.max(...p))) : null;
  const times = pools.flat();
  return times.length > 0 ? Math.min(...times) : null;
}

function MemberDoingLine({ seat, assignment }: { seat: Seat; assignment: AssignmentView | null }) {
  const stream = useSeatLiveStream(seat.runtime === 'running' ? seat.id : null);
  const doing = deriveSeatDoing(seat, stream, assignment);
  if (!doing) return null;
  return (
    <div data-testid={`seat-doing-${seat.id}`} className="mt-0.5 pl-[30px] truncate text-xs text-muted-foreground" title={doing}>
      <MarkdownContent content={doing} inline interactiveLinks={false} />
    </div>
  );
}

export function RightPanel() {
  const { updateDraftConfig, setFocusSeatId, setDrawerSeatId, compactSeat, dismissSeat } = useSwarmActions();
  const { snapshot, draftConfig, draftMentionCandidates, focusSeatId, quotas, boardEvents } = useShallowSwarm((s) => ({
    snapshot: s.snapshot,
    draftConfig: s.draftConfig,
    draftMentionCandidates: s.draftMentionCandidates,
    focusSeatId: s.focusSeatId,
    quotas: s.quotas,
    boardEvents: s.boardEvents,
  }));

  const [compacting, setCompacting] = useState(false);
  const [confirmDismissSeat, setConfirmDismissSeat] = useState<Seat | null>(null);
  const seatGroups = useMemo(() => (snapshot ? partitionMemberSeats(snapshot) : null), [snapshot]);

  if (!snapshot) {
    const draftProject = draftConfig.projectDir ? shortenPath(draftConfig.projectDir) : null;
    return (
      <aside className="w-[280px] shrink-0 h-full border-l border-border bg-background flex flex-col overflow-y-auto select-none">
        <section className="px-4 py-4 space-y-2.5 border-b border-border">
          <SectionLabel>环境</SectionLabel>
          <div className="flex items-center justify-between gap-1.5">
            <button
              type="button"
              data-testid="right-panel-pick-dir-btn"
              onClick={async () => {
                const dir = await window.swarmDesktop?.selectDirectory();
                if (dir) updateDraftConfig({ projectDir: dir });
              }}
              className="flex-1 min-w-0 flex items-center gap-2 text-left group cursor-pointer rounded-md py-1 -mx-1 px-1 hover:bg-accent transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
              title={draftConfig.projectDir ?? '点击绑定本地项目目录（留空则纯对话）'}
            >
              <Folder className="size-3.5 text-muted-foreground shrink-0" />
              {draftProject ? (
                <span className="truncate text-ui text-foreground group-hover:text-info-subtle-foreground transition-colors">
                  <span className="font-medium">{draftProject.folderName}</span>
                  <span className="text-muted-foreground ml-1 text-xs">{draftProject.displayPath}</span>
                </span>
              ) : (
                <span className="text-ui text-muted-foreground group-hover:text-foreground transition-colors">选择项目目录…</span>
              )}
            </button>
            {draftConfig.projectDir && (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                onClick={() => updateDraftConfig({ projectDir: null })}
                className="size-6 shrink-0 text-muted-foreground hover:text-foreground"
                title="取消绑定目录（切回纯对话）"
              >
                <X className="size-3" />
              </Button>
            )}
          </div>
        </section>
        {draftMentionCandidates.length > 0 && (
          <section aria-label="工作区成员" className="px-4 py-4 space-y-2.5">
            <SectionLabel as="h2">工作区成员 ({draftMentionCandidates.length})</SectionLabel>
            <ul className="space-y-2">
              {draftMentionCandidates.map((c) => (
                <li key={c.seatId} className="flex items-center gap-2 rounded-xl bg-muted p-2">
                  <SeatAvatar handle={c.handle} size={22} />
                  <div className="min-w-0">
                    <div className="truncate text-xs font-medium text-foreground">{c.handle}</div>
                    <div className="truncate text-xs text-muted-foreground">{formatModelShortName(c.modelId)}</div>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}
      </aside>
    );
  }

  const activeSeat = getActiveSeat(snapshot, focusSeatId);
  const activeSession = getSeatSession(snapshot, activeSeat);
  const ctx = formatContextUsage(activeSession?.context ?? null);
  const task = snapshot.task;
  const projectInfo = task.projectDir ? shortenPath(task.projectDir) : null;
  const liveIntegration = liveIntegrationWorktree(snapshot);
  const openTargetDir = task.isolatedWorktree
    ? (liveIntegration?.path ?? (task.status === 'completed' ? task.projectDir : null))
    : task.projectDir;
  const seatWorktree = activeSeat?.worktree ?? (activeSeat?.role === 'lead' && task.isolatedWorktree ? liveIntegration : null);
  const memberSeats = seatGroups?.active ?? [];
  const idleSeats = seatGroups?.idle ?? [];

  return (
    <aside className="w-[280px] shrink-0 h-full border-l border-border bg-background flex flex-col overflow-y-auto select-none">
      <WrapUpReceiptCard taskId={task.id} boardEvents={boardEvents} />

      <section className="px-4 py-3.5 space-y-2.5 flex-1">
        <SectionLabel>本任务成员 ({memberSeats.length})</SectionLabel>
        {memberSeats.length > 0 ? (
          <div className="-mx-1.5 space-y-0.5">
            {memberSeats.map((seat) => {
              const isFocused = focusSeatId === seat.id;

              const assignment = currentAssignmentOf(snapshot.assignments, seat.id);
              return (
                <div
                  key={seat.id}
                  onClick={() => setFocusSeatId(isFocused ? null : seat.id)}
                  className={cn(
                    'group relative rounded-lg px-1.5 py-1.5 transition-colors cursor-pointer',
                    isFocused ? 'bg-sidebar-selected' : 'hover:bg-accent',
                  )}
                >
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      aria-pressed={isFocused}
                      onClick={(e) => {
                        e.stopPropagation();
                        setFocusSeatId(isFocused ? null : seat.id);
                      }}
                      className="flex flex-1 items-center gap-2 min-w-0 text-left rounded-sm cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
                    >
                      <SeatAvatar handle={seat.handle} size={22} runtime={seat.runtime} />
                      <span className="text-ui font-medium text-foreground truncate">{seat.handle}</span>
                      {seat.ephemeral && <EphemeralTag />}
                    </button>
                    <div className="flex max-w-[55%] items-center gap-1.5 shrink-0 transition-opacity group-hover:opacity-0 group-focus-within:opacity-0">
                      <SeatStatusText
                        seat={seat}

                        quotaResetsAt={seat.runtime === 'quota_blocked' ? findQuotaResetAt(quotas, seat) : null}
                      />
                    </div>
                    <div className="absolute right-1 top-1 flex items-center gap-0.5 rounded-md bg-accent opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 focus-within:opacity-100">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={(e) => {
                          e.stopPropagation();
                          setDrawerSeatId(seat.id);
                        }}
                        className="h-6 px-1.5 text-xs text-muted-foreground hover:bg-background"
                      >
                        详情
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        onClick={(e) => {
                          e.stopPropagation();
                          setConfirmDismissSeat(seat);
                        }}
                        className="size-6 text-muted-foreground hover:text-destructive-subtle-foreground hover:bg-destructive-subtle"
                        title={`解雇 @${seat.handle}`}
                        aria-label={`解雇 @${seat.handle}`}
                      >
                        <UserMinus className="size-3.5" />
                      </Button>
                    </div>
                  </div>
                  <MemberDoingLine seat={seat} assignment={assignment} />
                  {assignment && (
                    <div className="mt-1.5 mb-0.5 pl-[30px]">
                      <StageTrack
                        state={assignment.state}
                        waitingOnUser={assignment.state === 'needs_user' || seat.runtime === 'awaiting_approval'}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <EmptyState variant="framed" data-testid="right-panel-empty-members" className="rounded-lg px-3 py-3">
            目前没有成员参与任务
          </EmptyState>
        )}
        <IdleSeatsGroup seats={idleSeats} />
      </section>

      <section className="border-t border-border px-4 pt-3 pb-1 space-y-2">
        <div className="flex items-center justify-between">
          <SectionLabel as="span">上下文</SectionLabel>
          <CompactButton
            seatId={activeSeat?.id ?? null}
            requesting={compacting}
            testId="right-panel-compact-btn"
            onClick={async () => {
              if (!activeSeat) return;
              setCompacting(true);
              try {
                await compactSeat(activeSeat.id);
              } finally {
                setCompacting(false);
              }
            }}
            disabled={!activeSession?.context || activeSeat?.runtime === 'running'}
            title={
              !activeSession?.context
                ? COMPACT_DISABLED_HINT
                : activeSeat?.runtime === 'running'
                  ? '本轮结束后才能压缩'
                  : '把较早的对话压缩成摘要，腾出上下文空间'
            }
            className="h-6 px-2 text-xs"
          />
        </div>
        <div className="flex items-baseline justify-between gap-2">
          <span
            className={cn('text-xs font-medium', ctx.isUnknown ? 'text-muted-foreground' : 'text-foreground')}
            data-testid="context-headline"
            title={ctx.headline === '窗口未知' ? CONTEXT_UNKNOWN_HINT : undefined}
          >
            {ctx.headline}
          </span>
          <span
            className="text-xs text-muted-foreground tabular-nums"
            data-testid="context-detail"
            title={ctx.isEstimated ? '包含内核估算口径（标注 ≈）' : undefined}
          >
            {ctx.detail}
          </span>
        </div>
        <div className="relative">
          {ctx.percent !== null ? (
            <div className="h-1.5 w-full rounded-full bg-secondary overflow-hidden">
              <div
                data-testid="context-progress-fill"
                className="h-full rounded-full bg-primary transition-all duration-300"
                style={{ width: `${ctx.percent}%` }}
              />
            </div>
          ) : (
            <Progress value={0} className="h-1.5" />
          )}
        </div>
        {activeSeat && <SessionMetrics session={activeSession} running={activeSeat.runtime === 'running'} />}
      </section>

      <section className="px-4 pt-2 pb-3.5">
        {activeSeat && (
          <div className="space-y-2 text-ui text-foreground">
            <button
              type="button"
              onClick={() => openTargetDir && void window.swarmDesktop?.openInFinder(openTargetDir)}
              disabled={!openTargetDir}
              className="w-full flex items-center gap-2 text-left group disabled:cursor-default cursor-pointer rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
              title={openTargetDir ?? (task.isolatedWorktree ? '独立工作树当前不可用' : '纯对话任务（未绑定目录）')}
            >
              <Folder className="size-3.5 text-muted-foreground shrink-0" />
              {projectInfo ? (
                <span className="truncate text-ui text-foreground group-hover:text-info-subtle-foreground transition-colors">
                  <span className="font-medium">{projectInfo.folderName}</span>
                  <span className="text-muted-foreground ml-1 text-xs">{projectInfo.displayPath}</span>
                </span>
              ) : (
                <span className="text-xs text-muted-foreground">纯对话（无本地目录）</span>
              )}
            </button>
            {(seatWorktree || task.integrationBranch || task.projectDir) && (
              <div className="flex items-center gap-2 min-w-0 text-muted-foreground">
                <GitBranch className="size-3.5 shrink-0" />
                <span className="truncate font-mono text-xs text-foreground-secondary">
                  {seatWorktree?.branch ?? task.integrationBranch ?? task.targetBranch ?? 'main'}
                </span>
                {seatWorktree?.dirty && (
                  <Badge variant="warning" className="ml-auto shrink-0 px-1.5 py-0 text-xs">
                    未提交
                  </Badge>
                )}
              </div>
            )}
            {task.isolatedWorktree && (
              <div
                data-testid="right-panel-isolated-worktree"
                className="flex items-center gap-1.5 text-xs text-muted-foreground"
                title={liveIntegration?.path ?? undefined}
              >
                <GitFork className="size-3.5 shrink-0 text-info-subtle-foreground" />
                <span>独立工作树</span>
                <span className="ml-auto truncate font-mono text-foreground-secondary">→ {task.targetBranch ?? 'HEAD'}</span>
              </div>
            )}
          </div>
        )}
      </section>

      <Dialog
        open={confirmDismissSeat !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmDismissSeat(null);
        }}
      >
        <DialogContent className="sm:max-w-[400px]">
          <DialogHeader>
            <DialogTitle>确认解雇 @{confirmDismissSeat?.handle}？</DialogTitle>
            <DialogDescription className="text-ui">
              解雇仅将该成员移出本任务：立即停止接收消息并从 @ 候选中移除，不影响工作区花名册与其他任务，历史看板记录仍会保留。
              {confirmDismissSeat?.worktree?.dirty && (
                <span className="block mt-1.5 text-warning-subtle-foreground font-medium">
                  注意：该成员工作树存在未合入的本地变更，确认解雇将丢弃未合入工作树。
                </span>
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setConfirmDismissSeat(null)}>
              取消
            </Button>
            <Button
              variant="destructive"
              size="sm"
              onClick={() => {
                if (!confirmDismissSeat) return;
                const t = confirmDismissSeat;
                setConfirmDismissSeat(null);
                void dismissSeat(t.id, Boolean(t.worktree?.dirty));
              }}
            >
              确认解雇
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </aside>
  );
}
