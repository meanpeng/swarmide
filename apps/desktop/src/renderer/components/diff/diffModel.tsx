/** Shared types and small pieces of the Diff page (three panes: entries · files · patch). */
import type { DeliveryDiffResult, GitStatusFile } from '@swarmide/shared';
import type { BadgeProps } from '@/components/ui';
import { cn } from '@/lib/utils';
import type { ReactNode } from 'react';

export interface RenderableDiffFile {
  path: string;
  status?: GitStatusFile['status'];
  fromGit?: boolean;
  additions: number | null;
  deletions: number | null;
  unifiedDiff: string | null;
  /** git/status fingerprint of exactly the patch shown (revertable files only). */
  fingerprint?: string;
}

/** What the left pane has selected: the main workspace, the merge preview, or one delivery. */
export type DiffSelection = { kind: 'workspace' } | { kind: 'merge' } | { kind: 'delivery'; assignmentId: string };

export const DIFF_LAYOUTS = [
  { value: 'unified', label: '统一' },
  { value: 'split', label: '并排' },
] as const;
export type DiffLayout = (typeof DIFF_LAYOUTS)[number]['value'];

export const STATUS_BADGE: Record<GitStatusFile['status'], { label: string; variant: NonNullable<BadgeProps['variant']> }> = {
  modified: { label: 'M', variant: 'warning' },
  added: { label: 'A', variant: 'success' },
  deleted: { label: 'D', variant: 'destructive' },
  renamed: { label: 'R', variant: 'info' },
  untracked: { label: 'U', variant: 'secondary' },
};

export const UNAVAILABLE_TITLE: Record<Extract<DeliveryDiffResult, { ok: false }>['reason'], string> = {
  not_git: '这个任务不在 Git 仓库里',
  no_commit: '还没有可看的提交',
  commit_missing: '交付提交已找不到',
  no_base: '找不到对比基线',
  git_failed: '读取差异失败',
};

/** Resolves a reviewer's blocker path against the files of a delivery (exact, then suffix match). */
export function matchDiffFile(files: { path: string }[], blockerFile: string): string | null {
  const b = blockerFile.replace(/^\.\//, '');
  return (files.find((f) => f.path === b) ?? files.find((f) => b.endsWith(`/${f.path}`) || f.path.endsWith(`/${b}`)))?.path ?? null;
}

export function DiffCountStat({ additions, deletions }: { additions: number | null; deletions: number | null }) {
  if (additions === null || deletions === null) return null;
  return (
    <span className="shrink-0 font-mono text-2xs tabular-nums">
      <span className="text-success-subtle-foreground">+{additions}</span>{' '}
      <span className="text-destructive-subtle-foreground">-{deletions}</span>
    </span>
  );
}

/** One selectable row in the Diff page's entry or file list. */
export function PaneItem({
  selected,
  onClick,
  testId,
  children,
  className,
}: {
  selected: boolean;
  onClick: () => void;
  testId?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      aria-pressed={selected}
      onClick={onClick}
      className={cn(
        'w-full cursor-pointer rounded-md px-2.5 py-1.5 text-left transition-colors',
        selected ? 'bg-sidebar-selected text-foreground' : 'text-foreground-secondary hover:bg-accent',
        className,
      )}
    >
      {children}
    </button>
  );
}
