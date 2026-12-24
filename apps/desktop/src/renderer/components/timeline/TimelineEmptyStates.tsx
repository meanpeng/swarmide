export function TimelineLoadError({ onRetry }: { onRetry: () => void }) {
  return (
    <div role="alert" className="flex flex-1 items-center justify-center gap-3 text-ui">
      暂时无法加载任务
      <button className="text-info underline" onClick={onRetry}>
        重新加载
      </button>
    </div>
  );
}

export function TimelineLoadingSkeleton() {
  return (
    <div data-testid="timeline-loading" aria-busy="true" aria-label="正在载入任务" className="flex-1 overflow-hidden px-6 py-6">
      <div className="mx-auto w-full max-w-[780px] space-y-6 animate-pulse">
        <div className="ml-auto h-9 w-2/5 rounded-2xl bg-secondary" />
        <div className="space-y-2.5">
          <div className="h-3 w-11/12 rounded bg-secondary" />
          <div className="h-3 w-4/5 rounded bg-secondary" />
          <div className="h-3 w-3/5 rounded bg-secondary" />
        </div>
        <div className="h-3 w-1/3 rounded bg-muted" />
        <div className="space-y-2.5">
          <div className="h-3 w-10/12 rounded bg-secondary" />
          <div className="h-3 w-2/3 rounded bg-secondary" />
        </div>
      </div>
    </div>
  );
}

export function TimelineEmptyState({ focusedHandle }: { focusedHandle?: string }) {
  return (
    <div className="py-20 text-center space-y-2">
      <div className="text-base font-semibold text-foreground">{focusedHandle ? `开始与 @${focusedHandle} 对话` : '开始你的新任务'}</div>
      <p className="text-ui text-muted-foreground max-w-[420px] mx-auto leading-relaxed">
        可直接单聊处理编码任务；需要跨模型协同开发或交叉审查时，告诉主控即可按需发起招聘计划。
      </p>
    </div>
  );
}
