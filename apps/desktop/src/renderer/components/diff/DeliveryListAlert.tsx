import { useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { Button } from '@/components/ui';
import { cn } from '@/lib/utils';
import type { DeliveriesState } from '../../lib/deliveryView';

/**
 * A failed `delivery/list`, kept apart from a genuinely empty list. The kernel can still provide delivery status and any matching cached Diff data; retry loads the full result.
 */
export function DeliveryListAlert({
  error,
  onRetry,
  className,
}: {
  error: NonNullable<DeliveriesState['listError']>;
  onRetry: () => Promise<void>;
  className?: string;
}) {
  const [retrying, setRetrying] = useState(false);
  const retry = async () => {
    setRetrying(true);
    try {
      await onRetry();
    } finally {
      setRetrying(false);
    }
  };
  return (
    <div
      role="alert"
      data-testid="delivery-list-error"
      className={cn(
        'flex items-start gap-2 rounded-lg border border-warning-line bg-warning-subtle px-2.5 py-2 text-xs text-warning-subtle-foreground',
        className,
      )}
    >
      <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
      <div className="min-w-0 flex-1 space-y-1">
        <div className="font-medium">{error.stale ? '交付明细刷新失败，保留可用的上次数据' : '交付列表读取失败，不代表没有交付'}</div>
        <div className="break-words text-2xs opacity-90">{error.message}</div>
        <div className="text-2xs opacity-90">可用的派工状态仍会显示，提交和 Diff 明细可能暂不可用。</div>
      </div>
      <Button
        type="button"
        size="sm"
        variant="outline"
        data-testid="delivery-list-retry"
        disabled={retrying}
        onClick={() => void retry()}
        className="h-6 shrink-0 px-2 text-xs"
      >
        {retrying ? '重试中…' : '重试'}
      </Button>
    </div>
  );
}
