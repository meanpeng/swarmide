import { Button, Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui';
import type { formatContextUsage } from '../../lib/metricsFormat';

function ContextRing({ percent }: { percent: number }) {
  const clamped = Math.max(0, Math.min(100, percent));
  const c = 2 * Math.PI * 5.5;
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" className="-rotate-90">
      <circle cx="7" cy="7" r={5.5} fill="none" stroke="currentColor" strokeWidth="1.75" className="text-border" />
      <circle
        cx="7"
        cy="7"
        r={5.5}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeDasharray={`${(clamped / 100) * c} ${c}`}
        className={clamped >= 85 ? 'text-destructive' : clamped >= 70 ? 'text-warning' : 'text-muted-foreground'}
      />
    </svg>
  );
}

/** Context-window usage of the active session; opens the right panel for details. */
export function ComposerContextIndicator({
  contextUsage,
  onOpenPanel,
}: {
  contextUsage: NonNullable<ReturnType<typeof formatContextUsage>>;
  onOpenPanel: () => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="composer-context-indicator"
          aria-label={`上下文 ${contextUsage.headline}`}
          onClick={onOpenPanel}
          className="h-7 gap-1.5 rounded-md px-1.5 text-2xs font-medium text-muted-foreground tabular-nums hover:text-foreground"
        >
          {contextUsage.percent !== null ? <ContextRing percent={contextUsage.percent} /> : contextUsage.headline}
        </Button>
      </TooltipTrigger>
      <TooltipContent>
        上下文 {contextUsage.headline}
        {contextUsage.detail ? ` (${contextUsage.detail})` : ''} · 点击展开右栏
      </TooltipContent>
    </Tooltip>
  );
}
