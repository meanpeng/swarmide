import { Button } from '@/components/ui';
import { cn } from '@/lib/utils';
import type { SourceFilter } from './LiveStreamsRegion';

type Mode = 'main' | 'all';

export function TimelineSourceControls({
  mode,
  source,
  sources,
  onSource,
  onMode,
}: {
  mode: Mode;
  source: SourceFilter;
  sources: readonly { value: SourceFilter; label: string }[];
  onSource: (source: SourceFilter) => void;
  onMode: (mode: Mode) => void;
}) {
  return (
    <div data-testid="timeline-activity-mode-switcher" className="flex items-center justify-end gap-2 text-2xs text-muted-foreground">
      {mode === 'all' && sources.length > 2 && (
        <div
          data-testid="timeline-source-filter"
          role="group"
          aria-label="按来源筛选"
          className="mr-auto flex min-w-0 flex-wrap items-center gap-1"
        >
          {sources.map((opt) => (
            <button
              key={opt.value}
              type="button"
              data-testid={`timeline-source-${opt.value}`}
              aria-pressed={source === opt.value}
              onClick={() => onSource(opt.value)}
              className={cn(
                'h-5 cursor-pointer rounded-sm px-1.5 text-2xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/60',
                source === opt.value ? 'bg-secondary text-foreground' : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {opt.label}
            </button>
          ))}
        </div>
      )}
      <div className="inline-flex items-center gap-0.5 rounded-md border border-border bg-surface p-0.5">
        {(['main', 'all'] as const).map((value) => (
          <Button
            key={value}
            type="button"
            variant="ghost"
            size="sm"
            data-testid={`timeline-mode-${value}`}
            aria-pressed={mode === value}
            onClick={() => onMode(value)}
            className={cn(
              'h-5 rounded-sm px-2 text-2xs',
              mode === value
                ? 'bg-background text-foreground shadow-xs hover:bg-background'
                : 'text-muted-foreground hover:text-foreground hover:bg-transparent',
            )}
          >
            {value === 'main' ? '主线对话' : '全部动态'}
          </Button>
        ))}
      </div>
    </div>
  );
}
