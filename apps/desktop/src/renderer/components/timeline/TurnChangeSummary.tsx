import { useMemo, useState } from 'react';
import { openLocalFile, showFileContextMenu } from '../../lib/localFileOpener';
import { ChevronRight, FileCode2, FilePlus2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { BoardEvent } from '@swarmide/shared';
import { parsePersistedSteps, parseLegacyToolCalls } from './StepsRenderer';
import { extractEditDiff } from './toolMeta';
import type { ToolStep } from './types';

export interface FileChange { path: string; name: string; additions: number; deletions: number; created: boolean; }

export function summarizeTurnChanges(turnEvents: BoardEvent[]): FileChange[] {
  const byPath = new Map<string, FileChange>();
  for (const ev of turnEvents) {
    for (const step of parsePersistedSteps(ev) ?? parseLegacyToolCalls(ev)) {
      if (step.kind !== 'tool' || step.status !== 'completed') continue;
      const diff = extractEditDiff(step as ToolStep);
      if (!diff) continue;
      const prev = byPath.get(diff.filePath);
      byPath.set(diff.filePath, {
        path: diff.filePath, name: diff.shortName,
        additions: (prev?.additions ?? 0) + diff.additions,
        deletions: (prev?.deletions ?? 0) + diff.deletions,
        created: (prev?.created ?? false) || Boolean(diff.isNewFile),
      });
    }
  }
  return [...byPath.values()];
}

const headline = (changes: FileChange[]) => {
  const created = changes.filter((c) => c.created).length;
  const edited = changes.length - created;
  return created && edited ? `已创建 ${created} 个、修改 ${edited} 个文件` : created ? `已创建 ${created} 个文件` : `已修改 ${edited} 个文件`;
};

const resolvePath = (p: string, projectDir: string | null) =>
  p.startsWith('/') ? p : projectDir ? `${projectDir.replace(/\/$/, '')}/${p}` : null;

export function TurnChangeSummary({ turnEvents, projectDir, onOpenDiff }: { turnEvents: BoardEvent[]; projectDir: string | null; onOpenDiff: () => void }) {
  const changes = useMemo(() => summarizeTurnChanges(turnEvents), [turnEvents]);
  const [open, setOpen] = useState(false);
  if (changes.length === 0) return null;
  const totalAdd = changes.reduce((n, c) => n + c.additions, 0);
  const totalDel = changes.reduce((n, c) => n + c.deletions, 0);

  return (
    <div data-testid="turn-change-summary" className="overflow-hidden rounded-xl border border-border bg-card text-ui">
      <div className="flex items-center">
        <button type="button" data-testid="turn-change-summary-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="group/summary flex min-w-0 flex-1 cursor-pointer items-center gap-2 py-2 pl-3.5 pr-2 text-left transition-colors hover:bg-accent/60 outline-none focus-visible:bg-accent/60">
          <ChevronRight aria-hidden="true" className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform duration-150', open && 'rotate-90')} />
          <span className="min-w-0 truncate font-medium text-foreground">{headline(changes)}</span>
          <span className="flex shrink-0 items-center gap-1.5 font-mono text-xs tabular-nums">
            {totalAdd > 0 && <span className="text-success-subtle-foreground">+{totalAdd}</span>}
            {totalDel > 0 && <span className="text-destructive-subtle-foreground">−{totalDel}</span>}
          </span>
        </button>
        <button type="button" data-testid="turn-change-summary-open-diff" onClick={onOpenDiff} className="mr-1.5 shrink-0 cursor-pointer rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/60">
          查看更改
        </button>
      </div>
      {open && (
        <ul data-testid="turn-change-summary-files" className="border-t border-border py-1">
          {changes.map((c) => {
            const abs = resolvePath(c.path, projectDir);
            const Icon = c.created ? FilePlus2 : FileCode2;
            return (
              <li key={c.path}>
                <button type="button" disabled={!abs} onClick={() => abs && openLocalFile(abs)} onContextMenu={(e) => abs && showFileContextMenu(e, { path: abs })} title={abs ?? c.path} className="flex w-full min-w-0 cursor-pointer items-center gap-2 px-3.5 py-1 text-left transition-colors hover:bg-accent/60 disabled:cursor-default disabled:hover:bg-transparent outline-none focus-visible:bg-accent/60">
                  <Icon className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 truncate text-foreground">{c.name}</span>
                  <span className="ml-auto flex shrink-0 items-center gap-1.5 font-mono text-xs tabular-nums">
                    {c.additions > 0 && <span className="text-success-subtle-foreground">+{c.additions}</span>}
                    {c.deletions > 0 && <span className="text-destructive-subtle-foreground">−{c.deletions}</span>}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
