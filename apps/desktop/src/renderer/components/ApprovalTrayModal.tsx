import { ExternalLink, ShieldAlert } from 'lucide-react';
import { Badge, Button, Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, EmptyState } from '@/components/ui';
import { useSwarmActions } from '../store/SwarmContext';
import { useShallowSwarm } from './useShallowSelector';
import { ApprovalGroups } from './cards/ApprovalGroups';

export function ApprovalTrayModal() {
  const { setApprovalTrayOpen, getTaskTitle, selectTask, setCenterTab } = useSwarmActions();
  const { allPendingApprovals, activeTaskId, approvalTrayOpen, tasks, globalPendingCount, decisionTodoByTask } = useShallowSwarm((s) => ({
    allPendingApprovals: s.allPendingApprovals,
    activeTaskId: s.activeTaskId,
    approvalTrayOpen: s.approvalTrayOpen,
    tasks: s.tasks,
    globalPendingCount: s.globalPendingCount,
    decisionTodoByTask: s.decisionTodoByTask,
  }));
  const jumpToTaskChat = (taskId: Parameters<typeof selectTask>[0]) => {
    setApprovalTrayOpen(false);
    setCenterTab('chat');
    void selectTask(taskId);
  };
  const decisionTasks = tasks
    .map((task) => ({
      ...task,
      decisionCount: decisionTodoByTask[task.id] ?? 0,
    }))
    .filter((task) => task.decisionCount > 0);
  const approvalTaskIds = [...new Set(allPendingApprovals.map((ap) => ap.taskId))];

  return (
    <Sheet open={approvalTrayOpen} onOpenChange={setApprovalTrayOpen}>
      <SheetContent side="right" className="w-[460px] max-w-[92vw] p-0" aria-label="全局待处理队列">
        <SheetHeader className="px-5 py-4">
          <div className="flex items-center gap-2 pr-8">
            <ShieldAlert className="size-4 text-warning-subtle-foreground shrink-0" />
            <SheetTitle>待你处理 ({globalPendingCount})</SheetTitle>
          </div>
          <SheetDescription className="sr-only">跨任务的权限审批与待决策事项</SheetDescription>
        </SheetHeader>
        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          {decisionTasks.length > 0 && (
            <div className="space-y-1.5">
              {decisionTasks.map((t) => (
                <div
                  key={t.id}
                  className="flex items-center justify-between gap-2 rounded-xl border border-border bg-surface px-3 py-2 text-xs"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="truncate font-medium text-foreground">{t.title}</span>
                    <Badge variant="warning" className="shrink-0">
                      {t.decisionCount} 项待决策
                    </Badge>
                  </div>
                  {t.id !== activeTaskId && (
                    <Button
                      type="button"
                      variant="link"
                      size="sm"
                      onClick={() => jumpToTaskChat(t.id)}
                      className="h-auto p-0 text-xs text-info-subtle-foreground shrink-0"
                    >
                      <span>切至该任务</span>
                      <ExternalLink className="size-3" />
                    </Button>
                  )}
                </div>
              ))}
            </div>
          )}
          {approvalTaskIds.length === 0 ? (
            <EmptyState>{decisionTasks.length === 0 ? '当前没有需要你处理的事项' : '没有待处理的权限审批请求'}</EmptyState>
          ) : (
            approvalTaskIds.map((taskId) => {
              const isOther = taskId !== activeTaskId;
              return (
                <div key={taskId} className="space-y-2">
                  <div className="flex items-center justify-between gap-2 px-1 text-xs text-muted-foreground">
                    <span className="font-medium truncate text-foreground">
                      {getTaskTitle(taskId)}
                      {isOther ? '（后台任务）' : ''}
                    </span>
                    {isOther && (
                      <Button
                        type="button"
                        variant="link"
                        size="sm"
                        onClick={() => jumpToTaskChat(taskId)}
                        className="h-auto p-0 text-xs text-info-subtle-foreground shrink-0"
                      >
                        <span>切至该任务</span>
                        <ExternalLink className="size-3" />
                      </Button>
                    )}
                  </div>
                  <ApprovalGroups approvals={allPendingApprovals.filter((ap) => ap.taskId === taskId)} />
                </div>
              );
            })
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
