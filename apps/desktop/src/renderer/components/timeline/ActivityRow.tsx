import type { ComponentProps, ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { cn } from '@/lib/utils';

export type ActivityTone = 'default' | 'running' | 'success' | 'warning' | 'danger';
const TONE_LABEL: Record<ActivityTone, string> = {
  default: 'text-muted-foreground',
  running: 'text-muted-foreground',
  success: 'text-success-subtle-foreground',
  warning: 'text-warning-subtle-foreground',
  danger: 'text-destructive-subtle-foreground',
};
const ROW_CLASS = 'group/activity flex min-h-7 w-full min-w-0 items-center gap-2 rounded-md px-1.5 text-left text-ui transition-colors';

type RowContent = {
  icon: ReactNode;
  label: ReactNode;
  meta?: ReactNode;
  hoverMeta?: ReactNode;
  tone?: ActivityTone;
  expandable?: boolean;
  open?: boolean;
  /** The icon slot holds more than one glyph (e.g. author → reviewer avatars). */
  wideIcon?: boolean;
};

function RowLine({ icon, label, meta, hoverMeta, tone = 'default', expandable, open, wideIcon = false }: RowContent) {
  return (
    <>
      <span
        aria-hidden="true"
        className={cn('shrink-0 [&_svg]:size-3.5', wideIcon ? 'flex items-center gap-1' : 'grid size-4 place-items-center')}
      >
        {icon}
      </span>
      <span
        className={cn(
          'min-w-0 truncate',
          TONE_LABEL[tone],
          tone === 'running' && 'activity-shimmer',
          'group-hover/activity:text-foreground',
        )}
      >
        {label}
      </span>
      {expandable && (
        <ChevronRight
          aria-hidden="true"
          className={cn(
            'size-3 shrink-0 text-muted-foreground transition-[transform,opacity] duration-150',
            open ? 'rotate-90 opacity-100' : 'opacity-0 group-hover/activity:opacity-100 group-focus-visible/activity:opacity-100',
          )}
        />
      )}
      <span className="ml-auto flex shrink-0 items-center gap-1.5 pl-2">
        {hoverMeta && (
          <span className="flex items-center gap-1.5 opacity-0 transition-opacity group-hover/activity:opacity-100 group-focus-within/activity:opacity-100">
            {hoverMeta}
          </span>
        )}
        {meta}
      </span>
    </>
  );
}

export function ActivityButton({
  icon,
  label,
  meta,
  hoverMeta,
  tone,
  expandable,
  open,
  wideIcon,
  className,
  ...buttonProps
}: RowContent & Omit<ComponentProps<'button'>, 'children'>) {
  return (
    <button
      type="button"
      {...buttonProps}
      className={cn(ROW_CLASS, 'cursor-pointer hover:bg-accent outline-none focus-visible:ring-2 focus-visible:ring-ring/60', className)}
    >
      <RowLine
        icon={icon}
        label={label}
        meta={meta}
        hoverMeta={hoverMeta}
        tone={tone}
        expandable={expandable}
        open={open}
        wideIcon={wideIcon}
      />
    </button>
  );
}

export function ActivityLine({
  icon,
  label,
  meta,
  hoverMeta,
  tone,
  className,
  ...divProps
}: RowContent & Omit<ComponentProps<'div'>, 'children'>) {
  return (
    <div {...divProps} className={cn(ROW_CLASS, 'hover:bg-accent', className)}>
      <RowLine icon={icon} label={label} meta={meta} hoverMeta={hoverMeta} tone={tone} />
    </div>
  );
}

export function ActivityDetails({ className, ...props }: ComponentProps<'div'>) {
  return <div {...props} className={cn('ml-[13px] mt-0.5 mb-1.5 border-l border-border pl-[17px]', className)} />;
}

export function ActivityDisclosure({
  icon,
  label,
  meta,
  hoverMeta,
  tone,
  open,
  onOpenChange,
  detailsClassName,
  children,
  ...rootProps
}: RowContent & { open: boolean; onOpenChange: (open: boolean) => void; detailsClassName?: string; children: ReactNode } & Omit<
    ComponentProps<'div'>,
    'children'
  >) {
  return (
    <div {...rootProps} className={cn('min-w-0', rootProps.className)}>
      <ActivityButton
        icon={icon}
        label={label}
        meta={meta}
        hoverMeta={hoverMeta}
        tone={tone}
        expandable
        open={open}
        aria-expanded={open}
        onClick={() => onOpenChange(!open)}
      />
      {open && <ActivityDetails className={cn('space-y-2 py-1 text-xs', detailsClassName)}>{children}</ActivityDetails>}
    </div>
  );
}
