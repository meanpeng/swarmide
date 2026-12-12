import type { ComponentPropsWithoutRef, ReactNode } from 'react';
import { cn } from '@/lib/utils';

const cardShellClass = (inDock = false, dockClass = 'space-y-2.5') =>
  inDock ? dockClass : 'space-y-2.5 rounded-xl border border-border bg-card p-3.5 shadow-xs';

function CardIconBadge({
  tone,
  children,
  className,
}: {
  tone: 'info' | 'success' | 'warning' | 'destructive';
  children: ReactNode;
  className?: string;
}) {
  const cls =
    tone === 'info'
      ? 'bg-info-subtle text-info-subtle-foreground'
      : tone === 'success'
        ? 'bg-success-subtle text-success-subtle-foreground'
        : tone === 'warning'
          ? 'bg-warning-subtle text-warning-subtle-foreground'
          : 'bg-destructive-subtle text-destructive-subtle-foreground';
  return <span className={cn('flex size-6 shrink-0 items-center justify-center rounded-md', cls, className)}>{children}</span>;
}

export function ReceiptDot() {
  return <span className="mx-1.5 text-faint-foreground">·</span>;
}

export function CardShell({
  inDock = false,
  dockClass,
  className,
  ...props
}: ComponentPropsWithoutRef<'div'> & {
  inDock?: boolean;
  dockClass?: string;
}) {
  return <div {...props} className={cn(cardShellClass(inDock, dockClass), className)} />;
}

/**
 * The one header every decision card uses (V1 R-UI-4): icon, title, a short detail, one line of context and,
 * on the right, the card's own status or controls. While the card waits on the user in the stream it says so.
 */
export function DecisionCardHeader({
  icon,
  tone,
  title,
  detail,
  description,
  aside,
  pending = false,
}: {
  icon: ReactNode;
  tone: 'info' | 'success' | 'warning' | 'destructive';
  title: ReactNode;
  detail?: ReactNode;
  description?: ReactNode;
  aside?: ReactNode;
  /** Shows 「需要你决定」 when the card has no controls of its own on the right. */
  pending?: boolean;
}) {
  const side =
    aside ??
    (pending ? (
      <span
        data-testid="decision-card-pending"
        className="rounded-full bg-warning-subtle px-2 py-0.5 text-2xs font-medium text-warning-subtle-foreground"
      >
        需要你决定
      </span>
    ) : null);
  return (
    <div data-testid="decision-card-header" className="flex min-w-0 items-start gap-2.5">
      <CardIconBadge tone={tone} className="mt-0.5">
        {icon}
      </CardIconBadge>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-ui font-semibold text-foreground">{title}</span>
          {detail && <span className="shrink-0 text-xs text-muted-foreground">{detail}</span>}
        </div>
        {description && <div className="mt-0.5 min-w-0 text-xs text-muted-foreground">{description}</div>}
      </div>
      {side && <div className="flex shrink-0 items-center gap-1.5">{side}</div>}
    </div>
  );
}
