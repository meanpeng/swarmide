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
  /** A popup list (mentions, files, commands). */
  popup: 'px-3.5 py-4 text-center text-xs text-muted-foreground',
} as const;

export function EmptyState({ variant = 'block', className, ...props }: React.ComponentProps<'div'> & { variant?: keyof typeof EMPTY_CLS }) {
  return <div data-slot="empty-state" className={cn(EMPTY_CLS[variant], className)} {...props} />;
}

/** One line of result feedback under a form or card: an error (alert) by default, a confirmation when `ok`. */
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
