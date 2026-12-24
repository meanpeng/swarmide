import { useEffect, useState } from 'react';
import { Ellipsis, FolderOpen, GitFork, PanelRight, ShieldAlert, SquareTerminal, Terminal, type IconType } from '@/lib/icons';
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Input,
  TabsList,
  TabsTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui';
import { cn } from '@/lib/utils';
import { useSwarmActions, type CenterTab } from '../store/SwarmContext';
import { useShallowSwarm } from './useShallowSelector';
import { SeatAvatar } from '../lib/avatars';
import { taskTodoCount } from '../store/taskState';
import { terminalDrawer, useTerminalDrawerOpen } from '../lib/terminalDrawer';
import { liveIntegrationWorktree } from '../lib/workspaceRoots';

const MAX_VISIBLE_CAPSULES = 3;
const VIEW_TABS: { id: CenterTab; label: string }[] = [
  { id: 'chat', label: '对话' },
  { id: 'board', label: '看板' },
  { id: 'diff', label: 'Diff' },
  { id: 'files', label: '文件' },
  { id: 'preview', label: '预览' },
];

function TopBarIconBtn({
  icon: Icon,
  label,
  tip = label,
  title = label,
  active,
  disabled,
  pressed,
  testId,
  onClick,
}: {
  icon: IconType;
  label: string;
  tip?: string;
  title?: string;
  active?: boolean;
  disabled?: boolean;
  pressed?: boolean;
  testId?: string;
  onClick: () => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          data-testid={testId}
          onClick={onClick}
          disabled={disabled}
          aria-label={label}
          aria-pressed={pressed}
          title={title}
          className={cn(active ? 'bg-accent text-foreground' : 'text-muted-foreground hover:text-foreground')}
        >
          <Icon className="size-4" />
        </Button>
      </TooltipTrigger>
      <TooltipContent>{tip}</TooltipContent>
    </Tooltip>
  );
}

export function TopBar() {
  const { setFocusSeatId, setRightPanelOpen, setApprovalTrayOpen, renameTask } = useSwarmActions();
  const {
    primaryNav,
    task,
    seats,
    worktrees,
    activeTaskSummary,
    activeTaskId,
    draftConfig,
    focusSeatId,
    rightPanelOpen,
    globalPendingCount,
  } = useShallowSwarm((s) => ({
    primaryNav: s.primaryNav,
    task: s.snapshot?.task,
    seats: s.snapshot?.seats,
    worktrees: s.snapshot?.worktrees,
    activeTaskSummary: s.tasks.find((t) => t.id === s.activeTaskId),
    activeTaskId: s.activeTaskId,
    draftConfig: s.draftConfig,
    focusSeatId: s.focusSeatId,
    rightPanelOpen: s.rightPanelOpen,
    globalPendingCount: s.globalPendingCount,
  }));

  const terminalOpen = useTerminalDrawerOpen();
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');

  const displayTitle = !activeTaskId ? '新任务' : (task?.title ?? activeTaskSummary?.title ?? 'Tutti');
  const liveIntegration = activeTaskId && worktrees ? liveIntegrationWorktree({ worktrees }) : null;
  const effectiveProjectDir = !activeTaskId ? draftConfig.projectDir : (task?.projectDir ?? null);
  const effectiveWorkDir = !activeTaskId
    ? draftConfig.projectDir
    : task?.isolatedWorktree
      ? (liveIntegration?.path ?? (task.status === 'completed' ? task.projectDir : null))
      : (task?.projectDir ?? null);
  const activeMembers = (seats ?? []).filter((s) => s.role === 'member' && s.lifecycle === 'active');

  const currentTaskPending = primaryNav === 'task' && activeTaskId && activeTaskSummary ? taskTodoCount(activeTaskSummary) : 0;
  const backgroundPendingCount =
    primaryNav === 'task' && activeTaskId ? Math.max(0, globalPendingCount - currentTaskPending) : globalPendingCount;

  useEffect(() => {
    setEditingTitle(false);
  }, [activeTaskId]);

  const commitRename = async () => {
    const trimmed = titleDraft.trim();
    setEditingTitle(false);
    if (activeTaskId && trimmed && trimmed !== displayTitle) await renameTask(activeTaskId, trimmed);
  };

  return (
    <header className="h-11 shrink-0 border-b border-border bg-background pl-4 pr-2 grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-3 drag-region select-none">
      <div className="flex min-w-0 no-drag">
        {editingTitle && activeTaskId ? (
          <Input
            autoFocus
            value={titleDraft}
            onChange={(e) => setTitleDraft(e.target.value)}
            onBlur={() => void commitRename()}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                void commitRename();
              } else if (e.key === 'Escape') setEditingTitle(false);
            }}
            aria-label="编辑任务标题"
            className="h-7 w-[220px] max-w-[320px] px-2 text-sm font-semibold"
          />
        ) : activeTaskId ? (
          <div className="flex min-w-0 items-center gap-2">
            <h1 className="min-w-[96px] max-w-[min(40vw,480px)] shrink">
              <button
                type="button"
                onClick={() => {
                  setTitleDraft(displayTitle);
                  setEditingTitle(true);
                }}
                title="点击重命名任务"
                className="block w-[calc(100%+0.75rem)] truncate rounded-md px-1.5 -mx-1.5 py-0.5 text-left text-sm font-semibold text-foreground transition-colors hover:bg-accent cursor-text outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
              >
                {displayTitle}
              </button>
            </h1>
            {task?.isolatedWorktree && (
              <Badge
                variant="info"
                data-testid="topbar-isolated-badge"
                title={`独立工作树${task.integrationBranch ? `（${task.integrationBranch}）` : ''}，合入目标分支：${task.targetBranch ?? 'HEAD'}`}
                className="shrink-0"
              >
                <GitFork className="size-3" />
                <span>独立工作树</span>
                <span className="font-mono">→ {task.targetBranch ?? 'HEAD'}</span>
              </Badge>
            )}
          </div>
        ) : (
          <h1 className="text-sm font-medium truncate min-w-[96px] max-w-[min(40vw,480px)] shrink rounded-md px-1.5 -mx-1.5 py-0.5 text-muted-foreground">
            {displayTitle}
          </h1>
        )}
      </div>

      <div className="no-drag">
        {activeTaskId && (
          <TabsList aria-label="任务视图切换" className="h-7 shrink-0 bg-transparent p-0">
            {VIEW_TABS.map((tab) => (
              <TabsTrigger
                key={tab.id}
                value={tab.id}
                className="h-7 px-2.5 text-ui shadow-none data-[state=active]:bg-accent data-[state=active]:shadow-none"
              >
                {tab.label}
              </TabsTrigger>
            ))}
          </TabsList>
        )}
      </div>

      <div className="flex min-w-0 items-center justify-end gap-1.5 no-drag">
        {activeMembers.length > 0 && !rightPanelOpen && (
          <div data-testid="topbar-member-capsules" className="hidden lg:flex items-center min-w-0 shrink-[4] overflow-hidden">
            {activeMembers.slice(0, MAX_VISIBLE_CAPSULES).map((seat) => {
              const isFocused = focusSeatId === seat.id;
              return (
                <Button
                  key={seat.id}
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setFocusSeatId(isFocused ? null : seat.id)}
                  className={cn('h-7 rounded-md px-1 text-xs shrink-0', isFocused && 'bg-accent')}
                  aria-label={`@${seat.handle}`}
                  title={isFocused ? `@${seat.handle}：点击返回全局对话` : `@${seat.handle}：点击切入聚焦视角`}
                >
                  <SeatAvatar handle={seat.handle} size={18} runtime={seat.runtime} />
                </Button>
              );
            })}
            {activeMembers.length > MAX_VISIBLE_CAPSULES && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="topbar-member-overflow"
                onClick={() => setRightPanelOpen(true)}
                className="h-7 rounded-md px-1.5 text-xs text-muted-foreground shrink-0"
                title={`其余成员：${activeMembers
                  .slice(MAX_VISIBLE_CAPSULES)
                  .map((m) => m.handle)
                  .join('、')}（点击展开右栏）`}
              >
                +{activeMembers.length - MAX_VISIBLE_CAPSULES}
              </Button>
            )}
          </div>
        )}
        {backgroundPendingCount > 0 && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="global-approval-badge"
            title="其他后台任务有待你处理的事项"
            onClick={() => setApprovalTrayOpen(true)}
            className="h-7 rounded-full bg-warning-subtle px-2.5 text-xs text-warning-subtle-foreground hover:bg-warning-subtle"
          >
            <ShieldAlert className="size-3.5 text-warning-subtle-foreground" />
            <span>待你处理</span>
            <Badge
              variant="warning"
              className="h-4 min-w-4 border-transparent bg-warning px-1 py-0 text-xs font-semibold text-warning-foreground tabular-nums"
            >
              {backgroundPendingCount}
            </Badge>
          </Button>
        )}

        <div className="inline-flex items-center gap-0.5">
          {activeTaskId && (
            <TopBarIconBtn
              icon={SquareTerminal}
              testId="terminal-toggle-btn"
              active={terminalOpen}
              pressed={terminalOpen}
              onClick={() => terminalDrawer.toggle()}
              label="内置终端"
              title="内置终端（⌃`）"
              tip="内置终端（⌃`）"
            />
          )}
          {effectiveWorkDir && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label="项目目录"
                  title="项目目录"
                  className="text-muted-foreground hover:text-foreground"
                >
                  <Ellipsis className="size-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-56">
                <DropdownMenuItem onSelect={() => void window.swarmDesktop?.openInFinder(effectiveWorkDir)}>
                  <FolderOpen className="text-muted-foreground" />
                  <span>{effectiveWorkDir !== effectiveProjectDir ? '在 Finder 中打开独立工作树' : '在 Finder 中打开'}</span>
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => void window.swarmDesktop?.openInTerminal(effectiveWorkDir)}>
                  <Terminal className="text-muted-foreground" />
                  <span>{effectiveWorkDir !== effectiveProjectDir ? '在系统终端中打开独立工作树' : '在系统终端中打开'}</span>
                </DropdownMenuItem>
                {effectiveProjectDir && effectiveWorkDir !== effectiveProjectDir && (
                  <DropdownMenuItem onSelect={() => void window.swarmDesktop?.openInFinder(effectiveProjectDir)}>
                    <FolderOpen className="text-muted-foreground" />
                    <span>在 Finder 中打开主目录</span>
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          <TopBarIconBtn
            icon={PanelRight}
            active={rightPanelOpen}
            onClick={() => setRightPanelOpen(!rightPanelOpen)}
            label={rightPanelOpen ? '折叠右侧栏' : '展开右侧栏'}
          />
        </div>
      </div>
    </header>
  );
}
