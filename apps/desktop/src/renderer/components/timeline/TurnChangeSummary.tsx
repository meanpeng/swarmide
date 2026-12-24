import { useContext } from 'react';
import { LinkBaseDirContext } from '../MarkdownContent';
import { openLocalFile, showFileContextMenu } from '../../lib/localFileOpener';
import { FileCode2, FilePlus2 } from '@/lib/icons';
import type { TurnFiles } from '@swarmide/shared';

const resolvePath = (p: string, projectDir: string | null) =>
  p.startsWith('/') ? p : projectDir ? `${projectDir.replace(/\/$/, '')}/${p}` : null;

/** Right-hand stat of a turn's process row: files changed with line totals when observed. */
export function TurnFilesStat({ files }: { files: TurnFiles }) {
  if (files.status !== 'observed' || files.items.length === 0) return null;
  const additions = files.items.reduce((n, c) => n + c.additions, 0);
  const deletions = files.items.reduce((n, c) => n + c.deletions, 0);
  return (
    <span data-testid="turn-files-stat" className="flex items-center gap-1.5 tabular-nums">
      改 {files.items.length} 文件
      {additions > 0 && <span className="font-mono text-success-subtle-foreground">+{additions}</span>}
      {deletions > 0 && <span className="font-mono text-destructive-subtle-foreground">−{deletions}</span>}
    </span>
  );
}

export const hasTurnFileDetails = (files: TurnFiles | undefined): boolean =>
  Boolean(files && files.status === 'observed' && files.items.length > 0);

/** Changed files of a turn, shown inside the expanded process row. */
export function TurnFilesList({ files, projectDir, onOpenDiff }: { files: TurnFiles; projectDir: string | null; onOpenDiff?: () => void }) {
  // A member's turn runs in its own worktree, which the surrounding SeatLinkBase provides.
  const baseDir = useContext(LinkBaseDirContext) ?? projectDir;
  if (files.status !== 'observed' || files.items.length === 0) return null;
  return (
    <div data-testid="turn-change-summary" className="text-xs">
      <div className="flex items-center gap-2 text-muted-foreground">
        <span>改动文件</span>
        {onOpenDiff && (
          <button
            type="button"
            data-testid="turn-change-summary-open-diff"
            onClick={onOpenDiff}
            className="cursor-pointer rounded-md px-1.5 py-0.5 hover:bg-accent hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            查看更改
          </button>
        )}
      </div>
      <ul data-testid="turn-change-summary-files" className="mt-0.5">
        {files.items.map((c) => {
          const abs = resolvePath(c.path, baseDir);
          const Icon = c.untracked ? FilePlus2 : FileCode2;
          return (
            <li key={c.path}>
              <button
                type="button"
                disabled={!abs}
                onClick={() => abs && openLocalFile(abs)}
                onContextMenu={(e) => abs && showFileContextMenu(e, { path: abs })}
                title={abs ?? c.path}
                className="flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-1.5 py-0.5 text-left transition-colors hover:bg-accent disabled:cursor-default disabled:hover:bg-transparent outline-none focus-visible:bg-accent"
              >
                <Icon className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 truncate text-foreground">{c.path}</span>
                <span className="ml-auto flex shrink-0 items-center gap-1.5 font-mono tabular-nums">
                  {c.additions > 0 && <span className="text-success-subtle-foreground">+{c.additions}</span>}
                  {c.deletions > 0 && <span className="text-destructive-subtle-foreground">−{c.deletions}</span>}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
