import { Archive, Check, Pencil, X } from '@/lib/icons';
import type { TaskId, TaskSummary } from '@swarmide/shared';
import { Badge, Button, Input } from '@/components/ui';
import { cn } from '@/lib/utils';
import { deriveTaskStatus, formatRelativeTime } from '../lib/metricsFormat';
import { taskTodoCount } from '../store/taskState';

export interface SidebarTaskRowProps {
  task: TaskSummary;
  isEnded: boolean;
  isSelected: boolean;
  isEditing: boolean;
  editTitle: string;
  streaming: boolean;
  unread: boolean;
  onSelect: (taskId: TaskId) => void;
  onStartEdit: (task: TaskSummary) => void;
  onChangeEditTitle: (value: string) => void;
  onCommitRename: (taskId: TaskId) => void;
  onCancelEdit: () => void;
  onArchive: (taskId: TaskId, task: TaskSummary) => void;
}

export function SidebarTaskRow({
  task,
  isEnded,
  isSelected,
  isEditing,
  editTitle,
  streaming,
  unread,
  onSelect,
  onStartEdit,
  onChangeEditTitle,
  onCommitRename,
  onCancelEdit,
  onArchive,
}: SidebarTaskRowProps) {
  const hasError = task.failedSeatCount > 0;
  const todoCount = taskTodoCount(task);
  const showUnread = todoCount === 0 && unread;
  const status = deriveTaskStatus({
    activityState: task.activityState,
    backgroundTaskCount: task.backgroundTaskCount,
    streaming,
    pendingCount: todoCount,
    hasError,
  });
  const unreadSuffix = unread ? ' · 有未看的新结果' : '';
  const rowTitle = `${task.title} · 状态：${status.label}${unreadSuffix} · 更新于 ${formatRelativeTime(task.updatedAt)} (${new Date(task.updatedAt).toLocaleString()})`;

  return (
    <div
      data-testid={`sidebar-task-${task.id}`}
      title={isEditing ? undefined : rowTitle}
      onClick={() => {
        if (!isEditing) onSelect(task.id);
      }}
      className={cn(
        'group relative flex items-center justify-between gap-1 rounded-lg py-1.5 pr-2 pl-[42px] text-ui transition-colors select-none border border-transparent',
        isSelected
          ? 'bg-sidebar-selected text-foreground font-medium'
          : showUnread
            ? 'text-foreground font-medium hover:bg-sidebar-accent'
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
            onChange={(e) => onChangeEditTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Enter') onCommitRename(task.id);
              if (e.key === 'Escape') onCancelEdit();
            }}
            className="h-6 px-1.5 py-0 text-xs"
          />
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={() => onCommitRename(task.id)}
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
            onClick={onCancelEdit}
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
              onSelect(task.id);
            }}
            aria-current={isSelected ? 'page' : undefined}
            className="min-w-0 flex-1 flex items-center gap-1.5 rounded-sm px-0.5 text-left cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            <span className="min-w-0 flex-1 truncate leading-snug">{task.title}</span>
            <span
              data-testid={`sidebar-task-status-${task.id}`}
              data-status={status.kind}
              className={cn(
                'size-1.5 shrink-0 rounded-full',
                status.kind === 'idle' || status.kind === 'ended' ? 'opacity-0' : status.dotClass,
                todoCount > 0 && 'hidden',
              )}
              title={status.label}
              aria-label={status.label}
            />
          </button>
          <div className="relative flex items-center shrink-0">
            {todoCount > 0 ? (
              <Badge
                data-testid={`sidebar-task-pending-${task.id}`}
                variant="warning"
                className="h-4 min-w-4 shrink-0 px-1 py-0 text-xs font-semibold tabular-nums transition-opacity group-hover:opacity-0 group-focus-within:opacity-0"
                title={`待你处理 ${todoCount} 项`}
                aria-label={`待你处理 ${todoCount} 项`}
              >
                {todoCount}
              </Badge>
            ) : (
              showUnread && (
                <Badge
                  data-testid={`sidebar-task-unread-${task.id}`}
                  variant="info"
                  className="h-4 shrink-0 px-1.5 py-0 text-2xs font-medium transition-opacity group-hover:opacity-0 group-focus-within:opacity-0"
                  title="有未看的新结果"
                  aria-label="有未看的新结果"
                >
                  未看
                </Badge>
              )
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
                  onStartEdit(task);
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
                  onArchive(task.id, task);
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
}
