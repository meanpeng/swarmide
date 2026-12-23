import { CircleAlert } from '@/lib/icons';
import { Badge } from '@/components/ui';
import { DiffCountStat, PaneItem, STATUS_BADGE, type RenderableDiffFile } from './diffModel';

/** Changed files of the selected entry, listed right under it. Files with open blockers carry a mark. */
export function DiffFileList({
  files,
  paths,
  togglePath,
  activePath,
  blockedPaths,
  onSelect,
}: {
  files: RenderableDiffFile[];
  paths?: string[];
  togglePath?: (path: string) => void;
  activePath: string | null;
  blockedPaths: ReadonlySet<string>;
  onSelect: (path: string) => void;
}) {
  return (
    <div data-testid="diff-file-list" className="space-y-0.5 pt-0.5 pb-1 pl-2">
      {files.map((f) => {
        const badge = f.status ? STATUS_BADGE[f.status] : null;
        return (
          <div key={f.path} className="flex items-center">
            {togglePath && f.fromGit && (
              <input
                type="checkbox"
                aria-label={'提交 ' + f.path}
                checked={!paths || paths.includes(f.path)}
                onChange={() => togglePath(f.path)}
              />
            )}
            <PaneItem className="min-w-0 flex-1" selected={activePath === f.path} onClick={() => onSelect(f.path)}>
              <div className="flex items-center gap-1.5" title={f.path}>
                {badge && (
                  <Badge variant={badge.variant} className="size-4 shrink-0 rounded-sm px-0 py-0 text-xs font-semibold">
                    {badge.label}
                  </Badge>
                )}
                <span className="min-w-0 flex-1 truncate text-ui">{f.path.split('/').pop() ?? f.path}</span>
                {blockedPaths.has(f.path) && (
                  <CircleAlert role="img" aria-label="有未解决的审查阻断" className="size-3.5 shrink-0 text-destructive" />
                )}
                <DiffCountStat additions={f.additions} deletions={f.deletions} />
              </div>
            </PaneItem>
          </div>
        );
      })}
    </div>
  );
}
