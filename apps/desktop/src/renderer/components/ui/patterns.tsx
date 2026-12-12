/**
 * Small page patterns that every view repeats. Use these instead of re-typing their classes, so headings,
 * empty states and inline feedback look the same on every page.
 */
import * as React from 'react';
import { cn } from '@/lib/utils';

type LabelTag = 'div' | 'span' | 'h2' | 'h3';

/** Heading of a panel section (「环境」「本任务成员」…). */
export function SectionLabel({ as: Tag = 'div', className, ...props }: React.ComponentProps<'div'> & { as?: LabelTag }) {
  return <Tag data-slot="section-label" className={cn('text-xs font-medium text-muted-foreground', className)} {...props} />;
}

/** Label of a group inside a card or a section. */
export function FieldLabel({ className, ...props }: React.ComponentProps<'div'>) {
  return <div data-slot="field-label" className={cn('text-2xs font-medium text-muted-foreground', className)} {...props} />;
}

const EMPTY_CLS = {
  /** Fills a whole page or tab that has nothing to show. */
  page: 'flex flex-1 items-center justify-center px-4 text-center text-ui text-muted-foreground',
  /** A list or region inside a page or dialog. */
  block: 'px-4 py-10 text-center text-xs text-muted-foreground',
  /** A dashed placeholder box standing in for a list or card group inside a page. */
  framed: 'rounded-xl border border-dashed border-border px-4 py-8 text-center text-xs text-muted-foreground',
  /** A narrow list (sidebar, file tree, board column, picker). */
  list: 'px-3 py-8 text-center text-xs text-muted-foreground',
  /** A popup list (mentions, files, commands). */
  popup: 'px-3.5 py-4 text-center text-xs text-muted-foreground',
} as const;

export function EmptyState({ variant = 'block', className, ...props }: React.ComponentProps<'div'> & { variant?: keyof typeof EMPTY_CLS }) {
  return <div data-slot="empty-state" className={cn(EMPTY_CLS[variant], className)} {...props} />;
}

/** One line of result feedback under a form or card: an error (alert) by default, a confirmation when `ok`. */
export function FeedbackLine({
  text,
  ok = false,
  size = '2xs',
  testId,
}: {
  text: string | null | undefined;
  ok?: boolean;
  size?: '2xs' | 'xs';
  testId?: string;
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

/** Top bar of a full page (成员, 设置): title on the left, page-level actions on the right; doubles as the window drag area. */
export function PageHeader({
  title,
  children,
  actions,
}: {
  title: React.ReactNode;
  children?: React.ReactNode;
  actions?: React.ReactNode;
}) {
  return (
    <header
      data-slot="page-header"
      className="drag-region flex h-11 shrink-0 select-none items-center justify-between gap-3 border-b border-border px-6"
    >
      <div className="no-drag flex min-w-0 items-center gap-4">
        <h1 className="shrink-0 text-sm font-semibold text-foreground">{title}</h1>
        {children}
      </div>
      {actions && <div className="no-drag flex shrink-0 items-center gap-2">{actions}</div>}
    </header>
  );
}

/** Summary strip at the top of a task tab (看板, Diff): what is shown, a one-line count, and the tab's controls. */
export function PageToolbar({
  title,
  summary,
  actions,
  className,
}: {
  title: React.ReactNode;
  summary?: React.ReactNode;
  actions?: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      data-slot="page-toolbar"
      className={cn('flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-surface px-6 py-2.5', className)}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2.5 text-xs">
        <span className="text-ui font-semibold text-foreground">{title}</span>
        {summary && <span className="text-muted-foreground">{summary}</span>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </div>
  );
}

/** A titled section of a page: title, one line of description, an optional action on the right, then its content. */
export function PageSection({
  title,
  desc,
  testId,
  action,
  className = 'space-y-3',
  children,
}: {
  title: React.ReactNode;
  desc?: React.ReactNode;
  testId?: string;
  action?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}) {
  const head = (
    <div>
      <h2 className="text-ui font-semibold text-foreground">{title}</h2>
      {desc && <p className="mt-0.5 text-xs text-muted-foreground">{desc}</p>}
    </div>
  );
  return (
    <section className={className} data-testid={testId}>
      {action ? (
        <div className="flex items-start justify-between gap-3">
          {head}
          {action}
        </div>
      ) : (
        head
      )}
      {children}
    </section>
  );
}
