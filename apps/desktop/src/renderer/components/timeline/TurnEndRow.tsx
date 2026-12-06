import { useState, type ReactNode } from 'react';
import { Check, CircleAlert, CircleCheck, CircleStop, Copy } from 'lucide-react';
import type { AgentMessagePayload } from '@swarmide/shared';
import { cn } from '@/lib/utils';
import { formatClockTime, formatElapsed } from '../../lib/metricsFormat';

type TurnEnd = NonNullable<AgentMessagePayload['turnEnd']>;

export function readTurnEnd(payload: unknown): TurnEnd | null {
  if (!payload || typeof payload !== 'object') return null;
  const t = (payload as AgentMessagePayload).turnEnd;
  return t && typeof t.stopReason === 'string' ? t : null;
}

const LABEL: Record<TurnEnd['stopReason'], string> = {
  end_turn: '已完成',
  interrupted: '已中断',
  max_tokens: '已达输出上限',
  refusal: '模型拒绝继续',
  error: '异常结束',
  quota_exhausted: '额度耗尽',
};

export function TurnEndRow({
  turnEnd,
  finishedAt,
  copyText,
  actions,
}: {
  turnEnd: TurnEnd;
  finishedAt: number;
  copyText: string;
  actions?: ReactNode;
}) {
  const [copied, setCopied] = useState(false);
  const ok = turnEnd.stopReason === 'end_turn';
  const stopped = turnEnd.stopReason === 'interrupted';
  const Icon = ok ? CircleCheck : stopped ? CircleStop : CircleAlert;
  const duration = turnEnd.durationMs !== null && turnEnd.durationMs >= 1000 ? formatElapsed(turnEnd.durationMs) : null;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(copyText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch { /* clipboard unavailable */ }
  };

  return (
    <div
      data-testid="turn-end-row"
      data-stop-reason={turnEnd.stopReason}
      className="group/turnend flex min-h-7 items-center gap-2 px-1.5 text-xs text-muted-foreground"
    >
      <Icon aria-hidden="true" className={cn('size-3.5 shrink-0', ok || stopped ? 'text-muted-foreground/80' : 'text-warning-subtle-foreground')} />
      <span className={cn(!ok && !stopped && 'text-warning-subtle-foreground')}>
        {LABEL[turnEnd.stopReason]}
        {duration && <span className="text-muted-foreground"> · 用时 {duration}</span>}
      </span>
      <span className="flex items-center gap-1 opacity-0 transition-opacity group-hover/turnend:opacity-100 group-hover/msg:opacity-100 focus-within:opacity-100">
        <span className="tabular-nums text-muted-foreground/70">{formatClockTime(finishedAt)}</span>
        {copyText.trim() && (
          <button
            type="button"
            data-testid="turn-end-copy"
            onClick={() => void copy()}
            title="复制回复"
            aria-label="复制回复"
            className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md hover:bg-accent hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
          </button>
        )}
        {actions}
      </span>
    </div>
  );
}
