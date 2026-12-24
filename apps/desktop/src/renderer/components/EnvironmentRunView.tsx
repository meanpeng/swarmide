import { useEffect, useState } from 'react';
import type { EnvironmentRun, EnvironmentRunStatus } from '@swarmide/shared';
import { AlertCircle, ChevronRight, CircleCheck, CircleDashed, Loader2, type IconType } from '@/lib/icons';
import { cn } from '@/lib/utils';

const STATUS: Record<EnvironmentRunStatus, { text: string; icon: IconType; tone?: string }> = {
  pending: { text: '等待初始化', icon: CircleDashed },
  running: { text: '正在初始化', icon: Loader2 },
  ready: { text: '初始化成功', icon: CircleCheck, tone: 'text-success-subtle-foreground' },
  failed: { text: '初始化失败', icon: AlertCircle, tone: 'text-destructive-subtle-foreground' },
  timed_out: { text: '初始化超时', icon: AlertCircle, tone: 'text-destructive-subtle-foreground' },
  cancelled: { text: '已取消', icon: AlertCircle, tone: 'text-warning-subtle-foreground' },
  interrupted: { text: '已中断，下次开工前重新执行', icon: CircleDashed, tone: 'text-warning-subtle-foreground' },
};

const elapsed = (ms: number): string => {
  const total = Math.max(0, Math.round(ms / 1000));
  return total < 60 ? `${total} 秒` : `${Math.floor(total / 60)} 分 ${total % 60} 秒`;
};

/** Seconds tick while the run is going; a finished run shows its fixed duration. */
function Duration({ run }: { run: EnvironmentRun }) {
  const [now, setNow] = useState(() => Date.now());
  const running = run.status === 'running';
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [running]);
  const end = running ? now : run.finishedAt;
  if (run.startedAt === null || end === null) return null;
  return <span className="tabular-nums text-muted-foreground">{elapsed(end - run.startedAt)}</span>;
}

/** State, duration, reason, warnings and log tail of one initialization. */
export function EnvironmentRunView({ run, testId }: { run: EnvironmentRun; testId: string }) {
  const { text, icon: Icon, tone } = STATUS[run.status];
  return (
    <div data-testid={testId} data-status={run.status} className="min-w-0 space-y-1.5 text-xs">
      <div role="status" className={cn('flex items-center gap-1.5', tone)}>
        <Icon className={cn('size-3.5 shrink-0', run.status === 'running' && 'animate-spin')} />
        <span>{text}</span>
        <Duration run={run} />
      </div>
      {run.reason && <p className="whitespace-pre-wrap break-words text-muted-foreground">{run.reason}</p>}
      {run.warnings.map((warning) => (
        <p key={warning} className="break-words text-warning-subtle-foreground">
          {warning}
        </p>
      ))}
      {run.log && (
        <details className="group/log">
          <summary className="flex cursor-pointer list-none items-center gap-1 text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
            <ChevronRight className="size-3 transition-transform group-open/log:rotate-90" />
            输出末尾
          </summary>
          <pre className="mt-1.5 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-background p-2.5 font-mono text-xs text-foreground">
            {run.log}
          </pre>
        </details>
      )}
    </div>
  );
}
