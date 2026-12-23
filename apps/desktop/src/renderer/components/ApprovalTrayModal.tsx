import { Button, Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, EmptyState } from '@/components/ui';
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
  const taskIds = [
    ...new Set([
      ...allPendingApprovals.map((ap) => ap.taskId),
      ...tasks.filter((t) => (decisionTodoByTask[t.id] ?? 0) > 0).map((t) => t.id),
    ]),
  ];

  return (
    <Sheet open={approvalTrayOpen} onOpenChange={setApprovalTrayOpen}>
      <SheetContent side="right" className="w-[460px] max-w-[92vw] p-0" aria-label="全局待处理队列">
        <SheetHeader className="px-5 py-4">
          <div className="flex items-center gap-2 pr-8">
            <SheetTitle>待你处理 ({globalPendingCount})</SheetTitle>
          </div>
          <SheetDescription className="sr-only">跨任务的权限审批与待决策事项</SheetDescription>
        </SheetHeader>
        <div className="flex-1 overflow-y-auto space-y-6 px-5 py-4">
          {taskIds.length === 0 && <EmptyState>当前没有需要你处理的事项</EmptyState>}
          {taskIds.map((taskId) => {
            const decisions = decisionTodoByTask[taskId] ?? 0;
            const approvals = allPendingApprovals.filter((ap) => ap.taskId === taskId);
            return (
              <section key={taskId} aria-label={getTaskTitle(taskId)} className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="min-w-0 truncate text-ui font-medium text-foreground">{getTaskTitle(taskId)}</h3>
                  {taskId !== activeTaskId && (
                    <Button type="button" variant="ghost" size="sm" onClick={() => jumpToTaskChat(taskId)} className="shrink-0">
                      打开任务
                    </Button>
                  )}
                </div>
                {approvals.length > 0 && <ApprovalGroups approvals={approvals} />}
                {decisions > 0 && (
                  <p className="text-xs text-warning-subtle-foreground">
                    {approvals.length > 0 ? '另有 ' : ''}
                    {decisions} 项待决策，需要打开任务处理
                  </p>
                )}
              </section>
            );
          })}
        </div>
      </SheetContent>
    </Sheet>
  );
}
