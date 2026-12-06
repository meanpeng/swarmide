import type { ComponentPropsWithoutRef, ReactNode } from 'react';
import { cn } from '@/lib/utils';

export const cardShellClass = (inDock = false, dockClass = 'space-y-2.5') =>
  inDock ? dockClass : 'space-y-2.5 rounded-xl border border-border bg-card p-3.5 shadow-xs';

export function CardIconBadge({ tone, children, className }: {
  tone: 'info' | 'success' | 'warning' | 'destructive'; children: ReactNode; className?: string;
}) {
  const cls = tone === 'info' ? 'bg-info/10 text-info-subtle-foreground'
    : tone === 'success' ? 'bg-success/10 text-success-subtle-foreground'
      : tone === 'warning' ? 'bg-warning/15 text-warning-subtle-foreground'
        : 'bg-destructive/10 text-destructive-subtle-foreground';
  return <span className={cn('flex size-6 shrink-0 items-center justify-center rounded-md', cls, className)}>{children}</span>;
}

export function ReceiptDot() {
  return <span className="mx-1.5 text-muted-foreground/60">·</span>;
}

export function FeedbackLine({ text, ok = false, size = '2xs', testId }: {
  text: string | null | undefined; ok?: boolean; size?: '2xs' | 'xs'; testId?: string;
}) {
  if (!text) return null;
  return (
    <p
      role={ok ? 'status' : 'alert'}
      data-testid={testId}
      className={cn(size === 'xs' ? 'text-xs' : 'text-2xs', ok ? 'text-success-subtle-foreground' : 'text-destructive-subtle-foreground')}
    >
      {text}
    </p>
  );
}

export function CardShell({ inDock = false, dockClass, className, ...props }: ComponentPropsWithoutRef<'div'> & {
  inDock?: boolean; dockClass?: string;
}) {
  return <div {...props} className={cn(cardShellClass(inDock, dockClass), className)} />;
}
