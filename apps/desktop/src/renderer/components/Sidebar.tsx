import { useMemo, useState } from 'react';
import { Archive, Check, ChevronDown, ChevronRight, Folder, MessageSquare, Pencil, Plus, Search, Settings, Users, X } from 'lucide-react';
import type { TaskId, TaskSummary } from '@swarmide/shared';
import { Badge, Button, Input, EmptyState } from '@/components/ui';
import { cn } from '@/lib/utils';
import { useSwarmActions, useSwarmSelector, type LiveSeatStream } from '../store/SwarmContext';
import { useShallowSwarm } from './useShallowSelector';
import { AvatarSlotsProvider, AvatarStack, shortenPath } from '../lib/avatars';
import { deriveTaskStatus, formatRelativeTime } from '../lib/metricsFormat';
import { taskTodoCount } from '../store/taskState';

const COLLAPSED_GROUPS_KEY = 'swarmide:sidebarCollapsedGroups:v1';
export const PURE_CHAT_GROUP_KEY = '__pure_chat__';
const MAX_WORKSPACE_AVATARS = 6;
/** Every task has a lead; the stack starts with it so a project row shows the whole team. */
const LEAD_HANDLE = '主控';

export interface WorkspaceGroup {
  key: string;
  projectDir: string | null;
  label: string;
  sublabel?: string;
  tooltip: string;
  isPureChat: boolean;
  activeTasks: TaskSummary[];
  endedTasks: TaskSummary[];
  memberHandles: string[];
  /** The project's avatar slots (same in every task of a project); null for the pure-chat bucket, whose tasks number their own. */
  avatarSlots: Readonly<Record<string, number>> | null;
  anyRunning: boolean;
  pendingApprovals: number;
  latestUpdatedAt: number;
}

const normalizeProjectDir = (dir: string | null | undefined): string | null => {
  const t = dir?.trim();
  return !t ? null : t === '/' ? '/' : t.replace(/\/+$/, '');
};

function loadCollapsedGroups(): Record<string, boolean> {
  try {
    const parsed = JSON.parse(window.localStorage?.getItem(COLLAPSED_GROUPS_KEY) || 'null') as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, boolean>) : {};
  } catch {
    return {};
  }
}

export function groupTasksByWorkspace(
  tasks: TaskSummary[],
  liveStreamsByTask: Record<string, Record<string, LiveSeatStream>> = {},
): WorkspaceGroup[] {
  const map = new Map<string, WorkspaceGroup>();
  for (const task of tasks) {
    if (task.status === 'archived') continue;
    const normDir = normalizeProjectDir(task.projectDir);
    const key = normDir ?? PURE_CHAT_GROUP_KEY;
    const isPureChat = normDir === null;
    let group = map.get(key);
    if (!group) {
      group = {
        key,
        projectDir: normDir,
        label: isPureChat ? '纯对话' : shortenPath(normDir!).folderName || normDir!,
        tooltip: isPureChat ? '未绑定项目目录的纯对话任务' : normDir!,
        isPureChat,
        activeTasks: [],
        endedTasks: [],
        memberHandles: [],
        avatarSlots: null,
        anyRunning: false,
        pendingApprovals: 0,
        latestUpdatedAt: task.updatedAt,
      };
      map.set(key, group);
    }
    (task.status === 'completed' ? group.endedTasks : group.activeTasks).push(task);
    if (task.anyRunning || (liveStreamsByTask[task.id] && Object.keys(liveStreamsByTask[task.id]!).length > 0)) group.anyRunning = true;
    group.pendingApprovals += taskTodoCount(task);
    if (task.updatedAt > group.latestUpdatedAt) group.latestUpdatedAt = task.updatedAt;
  }
  const labelCounts = new Map<string, number>();
  for (const g of map.values()) if (!g.isPureChat) labelCounts.set(g.label, (labelCounts.get(g.label) ?? 0) + 1);
  for (const g of map.values()) {
    if (!g.isPureChat && (labelCounts.get(g.label) ?? 0) > 1 && g.projectDir) g.sublabel = shortenPath(g.projectDir).displayPath;
    g.activeTasks.sort((a, b) => b.updatedAt - a.updatedAt);
    g.endedTasks.sort((a, b) => b.updatedAt - a.updatedAt);
    const seen = new Set<string>();
    for (const t of [...g.activeTasks, ...g.endedTasks]) {
      for (const h of t.memberHandles) {
        if (!seen.has(h)) {
          seen.add(h);
          g.memberHandles.push(h);
        }
      }
    }
    if (!g.isPureChat) {
      g.avatarSlots = Object.assign({}, ...[...g.activeTasks, ...g.endedTasks].reverse().map((t) => t.avatarSlots));
      const slotOf = (h: string) => g.avatarSlots?.[h] ?? Number.MAX_SAFE_INTEGER;
      g.memberHandles.sort((a, b) => slotOf(a) - slotOf(b));
    }
  }
  return Array.from(map.values()).sort((a, b) =>
    a.isPureChat !== b.isPureChat ? (a.isPureChat ? 1 : -1) : b.latestUpdatedAt - a.latestUpdatedAt,
  );
}

export function Sidebar() {
  const { setPrimaryNav, setSearchOpen, startDraftTask, selectTask, renameTask, archiveTask } = useSwarmActions();
  const { primaryNav, tasks, activeTaskId } = useShallowSwarm((s) => ({
    primaryNav: s.primaryNav,
    tasks: s.tasks,
    activeTaskId: s.activeTaskId,
  }));
  const streamingTaskKey = useSwarmSelector((s) =>
    Object.entries(s.liveStreamsByTask)
      .filter(([, m]) => Object.keys(m).length > 0)
      .map(([id]) => id)
      .sort()
      .join(','),
  );
  const isDraftMode = primaryNav === 'task' && !activeTaskId;
  const [editingTaskId, setEditingTaskId] = useState<TaskId | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>(loadCollapsedGroups);

  const liveStreamPresence = useMemo(() => {
    const out: Record<string, Record<string, LiveSeatStream>> = {};
    if (streamingTaskKey) {
      for (const id of streamingTaskKey.split(',')) out[id] = { _active: {} as LiveSeatStream };
    }
    return out;
  }, [streamingTaskKey]);
  const workspaceGroups = useMemo(() => groupTasksByWorkspace(tasks, liveStreamPresence), [tasks, liveStreamPresence]);

  const toggleGroup = (key: string) => {
    setCollapsedGroups((prev) => {
      const next = { ...prev, [key]: !prev[key] };
      try {
        window.localStorage?.setItem(COLLAPSED_GROUPS_KEY, JSON.stringify(next));
      } catch {
        /* noop */
      }
      return next;
    });
  };

  const commitRename = async (taskId: TaskId) => {
    const trimmed = editTitle.trim();
    setEditingTaskId(null);
    if (trimmed) await renameTask(taskId, trimmed);
  };

  const navCls = (active: boolean) =>
    cn(
      'w-full rounded-md px-2.5 h-8 text-ui font-normal border',
      active
        ? 'bg-sidebar-selected text-foreground font-medium border-transparent hover:bg-sidebar-selected'
        : 'text-sidebar-foreground border-transparent hover:bg-sidebar-accent',
    );

  const renderTaskRow = (task: TaskSummary, isEnded = false) => {
    const isSelected = primaryNav === 'task' && activeTaskId === task.id;
    const isEditing = editingTaskId === task.id;
    const isTaskRunning = task.anyRunning || Boolean(liveStreamPresence[task.id]);
    const hasError = task.failedSeatCount > 0;
    const todoCount = taskTodoCount(task);
    const status = deriveTaskStatus({
      isRunning: isTaskRunning,
      pendingCount: todoCount,
      completed: task.status === 'completed',
      hasError,
    });
    const rowTitle = `${task.title} · 状态：${status.label} · 更新于 ${formatRelativeTime(task.updatedAt)} (${new Date(task.updatedAt).toLocaleString()})`;

    return (
      <div
        key={task.id}
        data-testid={`sidebar-task-${task.id}`}
        title={isEditing ? undefined : rowTitle}
        onClick={() => {
          if (!isEditing) void selectTask(task.id);
        }}
        className={cn(
          'group relative flex items-center justify-between gap-1 rounded-md px-2 py-1.5 text-ui transition-colors select-none border border-transparent',
          isSelected
            ? 'bg-sidebar-selected text-foreground font-medium'
            : isEnded
              ? 'text-muted-foreground hover:bg-sidebar-accent hover:text-foreground'
              : 'text-foreground-secondary hover:bg-sidebar-accent hover:text-foreground',
        )}
      >
        {isEditing ? (
          <div className="flex items-center gap-1 w-full" onClick={(e) => e.stopPropagation()}>
            <Input
              autoFocus
              value={editTitle}
              onChange={(e) => setEditTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === 'Enter') void commitRename(task.id);
                if (e.key === 'Escape') setEditingTaskId(null);
              }}
              className="h-6 px-1.5 py-0 text-xs"
            />
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              onClick={() => void commitRename(task.id)}
              className="size-6 text-success-subtle-foreground hover:bg-success-subtle"
              title="保存名称"
              aria-label="保存名称"
            >
              <Check className="size-3.5" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              onClick={() => setEditingTaskId(null)}
              className="size-6 text-muted-foreground"
              title="取消"
              aria-label="取消重命名"
            >
              <X className="size-3.5" />
            </Button>
          </div>
        ) : (
          <>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                void selectTask(task.id);
              }}
              aria-current={isSelected ? 'page' : undefined}
              className="min-w-0 flex-1 flex items-center gap-1.5 rounded-sm px-0.5 text-left cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
            >
              <span
                data-testid={`sidebar-task-status-${task.id}`}
                data-status={status.kind}
                className={cn('h-1.5 w-1.5 shrink-0 rounded-full', status.dotClass)}
                title={status.label}
                aria-label={status.label}
              />
              <span className="truncate leading-snug">{task.title}</span>
            </button>
            <div className="relative flex items-center shrink-0">
              {todoCount > 0 && (
                <Badge
                  data-testid={`sidebar-task-pending-${task.id}`}
                  variant="warning"
                  className="h-4 min-w-4 shrink-0 px-1 py-0 text-2xs font-semibold tabular-nums transition-opacity group-hover:opacity-0 group-focus-within:opacity-0"
                  title={`待你处理 ${todoCount} 项`}
                  aria-label={`待你处理 ${todoCount} 项`}
                >
                  {todoCount}
                </Badge>
              )}
              <div
                className={cn(
                  'absolute right-0 top-1/2 -translate-y-1/2 flex items-center gap-0.5 rounded-sm pl-1 transition-opacity opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto group-focus-within:opacity-100 group-focus-within:pointer-events-auto',
                  isSelected ? 'bg-sidebar-selected' : 'bg-sidebar-accent',
                )}
              >
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  onClick={(e) => {
                    e.stopPropagation();
                    setEditingTaskId(task.id);
                    setEditTitle(task.title);
                  }}
                  className="size-6 rounded-sm text-muted-foreground hover:text-foreground"
                  title="重命名任务"
                  aria-label={`重命名任务 ${task.title}`}
                >
                  <Pencil className="size-3" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  onClick={(e) => {
                    e.stopPropagation();
                    void archiveTask(task.id);
                  }}
                  className="size-6 rounded-sm text-muted-foreground hover:text-foreground"
                  title="归档任务"
                  aria-label={`归档任务 ${task.title}`}
                >
                  <Archive className="size-3" />
                </Button>
              </div>
            </div>
          </>
        )}
      </div>
    );
  };

  return (
    <aside className="w-[240px] shrink-0 h-full bg-sidebar border-r border-sidebar-border flex flex-col select-none">
      <div className="h-11 shrink-0 drag-region" />
      <nav className="px-2.5 pb-2 space-y-0.5 no-drag" aria-label="主导航">
        {[
          { icon: Plus, label: '新任务', hint: '⌘N', active: isDraftMode, testId: 'new-task-btn', onClick: () => startDraftTask() },
          { icon: Search, label: '搜索', hint: '⌘K', active: false, onClick: () => setSearchOpen(true) },
          { icon: Users, label: '成员', active: primaryNav === 'roles', onClick: () => setPrimaryNav('roles') },
        ].map(({ icon: Icon, label, hint, active, testId, onClick }) => (
          <Button
            key={label}
            type="button"
            variant="ghost"
            data-testid={testId}
            onClick={onClick}
            className={cn(hint ? 'justify-between' : 'justify-start gap-2.5', navCls(active))}
          >
            <span className="flex items-center gap-2.5">
              <Icon className="size-4 text-muted-foreground stroke-[1.8]" />
              <span>{label}</span>
            </span>
            {hint && <span className="text-2xs text-muted-foreground font-mono">{hint}</span>}
          </Button>
        ))}
      </nav>

      <div className="flex-1 overflow-y-auto px-2.5 py-2 space-y-3 no-drag">
        {workspaceGroups.map((group) => {
          const isCollapsed = Boolean(collapsedGroups[group.key]);
          const totalCount = group.activeTasks.length + group.endedTasks.length;
          const slug = group.isPureChat ? 'pure-chat' : group.label;
          return (
            <AvatarSlotsProvider key={group.key} value={group.avatarSlots}>
              <section data-testid={`workspace-group-${slug}`} className="space-y-0.5">
                <div
                  data-testid="workspace-group-header"
                  className="group/ws rounded-lg px-2 py-1.5 hover:bg-sidebar-accent transition-colors"
                  title={group.tooltip}
                >
                  <div className="flex items-center justify-between gap-1">
                    <button
                      type="button"
                      data-testid={`workspace-toggle-${slug}`}
                      aria-expanded={!isCollapsed}
                      onClick={() => toggleGroup(group.key)}
                      className="flex-1 min-w-0 flex items-center gap-1.5 text-left cursor-pointer rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
                    >
                      {isCollapsed ? (
                        <ChevronRight className="size-3.5 text-muted-foreground shrink-0" />
                      ) : (
                        <ChevronDown className="size-3.5 text-muted-foreground shrink-0" />
                      )}
                      {group.isPureChat ? (
                        <MessageSquare className="size-4 text-muted-foreground shrink-0" />
                      ) : (
                        <Folder className="size-4 text-muted-foreground shrink-0" />
                      )}
                      <span className="text-ui font-semibold text-foreground truncate">{group.label}</span>
                      {group.sublabel && <span className="text-2xs text-muted-foreground truncate">{group.sublabel}</span>}
                      {group.anyRunning && (
                        <span
                          data-testid="workspace-running-dot"
                          className="h-1.5 w-1.5 shrink-0 rounded-full bg-success animate-pulse"
                          title="该工作区有运行中任务"
                        />
                      )}
                    </button>
                    <div className="flex items-center gap-1 shrink-0">
                      {group.pendingApprovals > 0 && isCollapsed && (
                        <Badge
                          data-testid="workspace-pending-badge"
                          variant="warning"
                          className="h-4 min-w-4 px-1 py-0 text-2xs font-semibold tabular-nums"
                          title={`待你处理 ${group.pendingApprovals} 项`}
                          aria-label={`待你处理 ${group.pendingApprovals} 项`}
                        >
                          {group.pendingApprovals}
                        </Badge>
                      )}
                      {isCollapsed && <span className="text-2xs text-muted-foreground tabular-nums pr-0.5">{totalCount}</span>}
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        data-testid={`workspace-new-task-${slug}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          startDraftTask(group.projectDir);
                        }}
                        className="size-6 opacity-70 group-hover/ws:opacity-100 text-muted-foreground hover:text-foreground"
                        title={group.isPureChat ? '新建纯对话任务' : `在 ${group.label} 中新建任务`}
                        aria-label={group.isPureChat ? '新建纯对话任务' : `在 ${group.label} 中新建任务`}
                      >
                        <Plus className="size-3.5" />
                      </Button>
                    </div>
                  </div>
                  {group.memberHandles.length > 0 && (
                    <div
                      data-testid={`workspace-members-${slug}`}
                      className="mt-1.5 flex items-center pl-5"
                      title={`主控 + ${group.memberHandles.length} 位成员：${group.memberHandles.join('、')}`}
                    >
                      <AvatarStack
                        handles={[LEAD_HANDLE, ...group.memberHandles.slice(0, MAX_WORKSPACE_AVATARS)]}
                        cutout="var(--sidebar)"
                      />
                      {group.memberHandles.length > MAX_WORKSPACE_AVATARS && (
                        <span
                          data-testid={`workspace-members-overflow-${slug}`}
                          className="ml-1 inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-sidebar-accent px-1.5 text-2xs font-semibold tabular-nums text-muted-foreground ring-1 ring-sidebar-border"
                        >
                          +{group.memberHandles.length - MAX_WORKSPACE_AVATARS}
                        </span>
                      )}
                    </div>
                  )}
                </div>
                {!isCollapsed && (
                  <div className="pl-2 space-y-1">
                    {group.activeTasks.length > 0 && (
                      <div className="space-y-0.5">{group.activeTasks.map((t) => renderTaskRow(t, false))}</div>
                    )}
                    {group.endedTasks.length > 0 && (
                      <div className={group.activeTasks.length > 0 ? 'pt-1 space-y-0.5' : 'space-y-0.5'}>
                        <div className="px-2.5 pt-0.5 pb-0.5 text-2xs font-medium text-muted-foreground tracking-wide">已结束</div>
                        {group.endedTasks.map((t) => renderTaskRow(t, true))}
                      </div>
                    )}
                  </div>
                )}
              </section>
            </AvatarSlotsProvider>
          );
        })}
        {workspaceGroups.length === 0 && (
          <EmptyState variant="list" className="leading-relaxed">
            <p>暂无任务</p>
            <p className="mt-1">点击上方「+ 新任务」开始</p>
          </EmptyState>
        )}
      </div>

      <div className="shrink-0 border-t border-sidebar-border p-2.5 no-drag">
        <Button
          type="button"
          variant="ghost"
          onClick={() => setPrimaryNav('settings')}
          className={cn('justify-start gap-2.5', navCls(primaryNav === 'settings'))}
        >
          <Settings className="size-4 text-muted-foreground stroke-[1.8]" />
          <span>设置</span>
        </Button>
      </div>
    </aside>
  );
}
