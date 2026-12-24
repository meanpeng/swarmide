import type { SeatId } from '@swarmide/shared';
import { Button } from '@/components/ui';
import { Loader2 } from '@/lib/icons';
import { useSwarmSelector } from '../store/SwarmContext';
import { formatElapsed } from '../lib/metricsFormat';
import { useIntervalNow } from './shared';

/** When the engine started compacting this seat's context, or null while it is not. */
export const useCompactingSince = (seatId: SeatId | null): number | null =>
  useSwarmSelector((s) => (seatId ? (s.snapshot?.activity.compacting[seatId] ?? null) : null));

/** 压缩按钮：引擎压缩期间保持禁用并显示已用时长，直到内核报告结束。 */
export function CompactButton({
  seatId,
  requesting,
  disabled,
  title,
  onClick,
  className,
  testId,
}: {
  seatId: SeatId | null;
  requesting: boolean;
  disabled: boolean;
  title?: string;
  onClick: () => void;
  className?: string;
  testId: string;
}) {
  const since = useCompactingSince(seatId);
  const now = useIntervalNow(since !== null);
  const busy = requesting || since !== null;
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={onClick}
      disabled={disabled || busy}
      title={title}
      className={className}
      data-testid={testId}
    >
      {busy && <Loader2 className="size-3 animate-spin" />}
      {busy ? `压缩中${since !== null ? ` ${formatElapsed(now - since)}` : '…'}` : '压缩'}
    </Button>
  );
}
