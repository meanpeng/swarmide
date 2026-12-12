import { useEffect, useState } from 'react';
import { FolderOpen, PanelRight, ShieldAlert, SquareTerminal, Terminal, type LucideIcon } from 'lucide-react';
import { Badge, Button, Input, Separator, TabsList, TabsTrigger, Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui';
import { cn } from '@/lib/utils';
import { useSwarmActions, type CenterTab } from '../store/SwarmContext';
import { useShallowSwarm } from './useShallowSelector';
import { SeatAvatar } from '../lib/avatars';
import { taskTodoCount } from '../store/taskState';
import { terminalDrawer, useTerminalDrawerOpen } from '../lib/terminalDrawer';

const MAX_VISIBLE_CAPSULES = 3;
const VIEW_TABS: { id: CenterTab; label: string }[] = [
  { id: 'chat', label: '对话' },
  { id: 'board', label: '看板' },
  { id: 'diff', label: 'Diff' },
  { id: 'files', label: '文件' },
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
  icon: LucideIcon;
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
          <Icon className="size-4 stroke-[1.75]" />
        </Button>
      </TooltipTrigger>
      <TooltipContent>{tip}</TooltipContent>
    </Tooltip>
  );
}

export function TopBar() {
  const { setFocusSeatId, setRightPanelOpen, setApprovalTrayOpen, renameTask } = useSwarmActions();
  const { primaryNav, task, seats, activeTaskSummary, activeTaskId, draftConfig, focusSeatId, rightPanelOpen, globalPendingCount } =
    useShallowSwarm((s) => ({
      primaryNav: s.primaryNav,
      task: s.snapshot?.task,
      seats: s.snapshot?.seats,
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
  const effectiveProjectDir = !activeTaskId ? draftConfig.projectDir : (task?.projectDir ?? null);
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
    <header className="h-11 shrink-0 border-b border-border bg-background/95 backdrop-blur-sm px-4 flex items-center justify-between gap-3 drag-region select-none">
      <div className="flex items-center gap-3 min-w-0 no-drag">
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
          <h1 className="min-w-[96px] max-w-[min(40vw,480px)] shrink">
            <button
              type="button"
              onClick={() => {
                setTitleDraft(displayTitle);
                setEditingTitle(true);
              }}
              title="点击重命名任务"
              className="block w-full truncate rounded-md px-1.5 -mx-1.5 py-0.5 text-left text-sm font-semibold text-foreground transition-colors hover:bg-accent cursor-text outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
            >
              {displayTitle}
            </button>
          </h1>
        ) : (
          <h1 className="text-sm font-medium truncate min-w-[96px] max-w-[min(40vw,480px)] shrink rounded-md px-1.5 -mx-1.5 py-0.5 text-muted-foreground">
            {displayTitle}
          </h1>
        )}

        {activeTaskId && (
          <TabsList aria-label="任务视图切换" className="h-7 shrink-0 p-0.5">
            {VIEW_TABS.map((tab) => (
              <TabsTrigger key={tab.id} value={tab.id} className="h-6 px-2.5 text-xs">
                {tab.label}
              </TabsTrigger>
            ))}
          </TabsList>
        )}

        {activeMembers.length > 0 && !rightPanelOpen && (
          <div
            data-testid="topbar-member-capsules"
            className="hidden lg:flex items-center gap-1 pl-2.5 border-l border-border min-w-0 shrink-[4] overflow-hidden"
          >
            {activeMembers.slice(0, MAX_VISIBLE_CAPSULES).map((seat) => {
              const isFocused = focusSeatId === seat.id;
              return (
                <Button
                  key={seat.id}
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setFocusSeatId(isFocused ? null : seat.id)}
                  className={cn(
                    'h-6 rounded-full p-0.5 xl:pl-1 xl:pr-2 text-xs border shrink-0',
                    isFocused
                      ? 'bg-info-subtle border-info-line text-info-subtle-foreground hover:bg-info-subtle'
                      : 'bg-muted border-border text-foreground hover:bg-accent',
                  )}
                  title={isFocused ? `@${seat.handle}：点击返回全局对话` : `@${seat.handle}：点击切入聚焦视角`}
                >
                  <SeatAvatar handle={seat.handle} size={18} runtime={seat.runtime} />
                  <span className="hidden xl:inline max-w-[72px] truncate">{seat.handle}</span>
                </Button>
              );
            })}
            {activeMembers.length > MAX_VISIBLE_CAPSULES && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="topbar-member-overflow"
                onClick={() => setRightPanelOpen(true)}
                className="h-6 rounded-full px-2 text-xs text-muted-foreground shrink-0"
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
      </div>

      <div className="flex items-center gap-1.5 shrink-0 no-drag">
        {backgroundPendingCount > 0 && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="global-approval-badge"
            title="其他后台任务有待你处理的事项"
            onClick={() => setApprovalTrayOpen(true)}
            className="h-7 rounded-full border border-warning-line bg-warning-subtle px-2.5 text-xs text-warning-subtle-foreground hover:bg-warning-subtle"
          >
            <ShieldAlert className="size-3.5 text-warning-subtle-foreground" />
            <span>待你处理</span>
            <Badge
              variant="warning"
              className="h-4 min-w-4 border-transparent bg-warning px-1 py-0 text-2xs font-semibold text-warning-foreground tabular-nums"
            >
              {backgroundPendingCount}
            </Badge>
          </Button>
        )}

        <div className="inline-flex items-center gap-0.5">
          <TopBarIconBtn
            icon={FolderOpen}
            disabled={!effectiveProjectDir}
            onClick={() => effectiveProjectDir && void window.swarmDesktop?.openInFinder(effectiveProjectDir)}
            label={effectiveProjectDir ? `在 Finder 中打开 ${effectiveProjectDir}` : '纯对话任务无项目目录'}
            tip={effectiveProjectDir ? '在 Finder 中打开目录' : '纯对话任务无项目目录'}
          />
          <TopBarIconBtn
            icon={Terminal}
            disabled={!effectiveProjectDir}
            onClick={() => effectiveProjectDir && void window.swarmDesktop?.openInTerminal(effectiveProjectDir)}
            label={effectiveProjectDir ? '在终端中打开项目目录' : '纯对话任务无项目目录'}
            tip={effectiveProjectDir ? '在终端中打开' : '纯对话任务无项目目录'}
          />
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
          <Separator orientation="vertical" className="mx-0.5 h-3.5" />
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
