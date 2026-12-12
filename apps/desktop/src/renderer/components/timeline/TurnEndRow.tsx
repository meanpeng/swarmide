import type { ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';
import type { TurnMessagePayload } from '@swarmide/shared';
import { formatClockTime } from '../../lib/metricsFormat';
import { useCopyFeedback } from '../shared';

export type TurnEnd = NonNullable<TurnMessagePayload['turnEnd']>;

export function readTurnEnd(payload: unknown): TurnEnd | null {
  if (!payload || typeof payload !== 'object') return null;
  const t = (payload as TurnMessagePayload).turnEnd;
  return t && typeof t.stopReason === 'string' ? t : null;
}

/** Shown in the process row only when a turn did not end normally. */
export const TURN_STOP_LABEL: Record<Exclude<TurnEnd['stopReason'], 'end_turn'>, string> = {
  interrupted: '已中断',
  max_tokens: '已达输出上限',
  refusal: '模型拒绝继续',
  error: '异常结束',
  quota_exhausted: '额度耗尽',
};

/** Finish time, copy and checkpoint actions, shown at low contrast on the right of a finished turn's footer row. */
export function TurnEndActions({ finishedAt, copyText, actions }: { finishedAt: number; copyText: string | null; actions?: ReactNode }) {
  const [copied, copy] = useCopyFeedback();
  return (
    <span
      data-testid="turn-end-actions"
      className="flex shrink-0 items-center gap-1 text-xs text-faint-foreground transition-colors group-hover/turnend:text-muted-foreground group-hover/msg:text-muted-foreground focus-within:text-muted-foreground"
    >
      <span className="tabular-nums">{formatClockTime(finishedAt)}</span>
      {copyText?.trim() && (
        <button
          type="button"
          data-testid="turn-end-copy"
          onClick={() => copy(copyText)}
          title="复制回复"
          aria-label="复制回复"
          className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-current transition-colors hover:bg-accent hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
        >
          {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
        </button>
      )}
      {actions}
    </span>
  );
}
