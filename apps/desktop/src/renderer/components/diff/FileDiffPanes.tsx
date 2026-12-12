import { Check, Copy, FileCode2, RotateCcw } from 'lucide-react';
import { Badge, Button, EmptyState } from '@/components/ui';
import { CodeDiffViewer, type DiffLineNote } from '../CodeDiffViewer';
import { useCopyFeedback } from '../shared';
import { DiffCountStat, PaneItem, STATUS_BADGE, type DiffLayout, type RenderableDiffFile } from './diffModel';

export interface FileRevertControl {
  /** Path armed for the second, confirming click. */
  confirmPath: string | null;
  revertingPath: string | null;
  onRevert: (file: RenderableDiffFile) => void;
}

/**
 * Middle and right panes of the Diff page: the changed files, then the selected file's patch. Line comments
 * go to the delivery's author when `onLineComment` is given; workspace files can be reverted when `revert` is.
 */
export function FileDiffPanes({
  files,
  activeFile,
  onSelectFile,
  layout,
  viewerKey,
  lineNotes,
  onLineComment,
  revert,
}: {
  files: RenderableDiffFile[];
  activeFile: RenderableDiffFile | null;
  onSelectFile: (path: string) => void;
  layout: DiffLayout;
  /** Remounts the viewer per task / delivery / file so comment drafts never leak across them. */
  viewerKey: string;
  lineNotes: DiffLineNote[];
  onLineComment?: (input: { line: number; lineText: string; comment: string }) => Promise<void>;
  revert?: FileRevertControl;
}) {
  const [copied, copy] = useCopyFeedback(1600);
  return (
    <div className="flex min-h-0 flex-1">
      <div
        data-testid="diff-file-list"
        className="w-[248px] shrink-0 space-y-0.5 overflow-y-auto border-r border-border p-2 @max-4xl:w-[200px]"
      >
        {files.map((f) => {
          const badge = f.status ? STATUS_BADGE[f.status] : null;
          const fileName = f.path.split('/').pop() ?? f.path;
          const dirName = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '';
          return (
            <PaneItem key={f.path} selected={activeFile?.path === f.path} onClick={() => onSelectFile(f.path)}>
              <div className="flex items-center justify-between gap-1.5">
                <span className="flex min-w-0 items-center gap-1.5">
                  {badge && (
                    <Badge variant={badge.variant} className="size-4 shrink-0 rounded-sm px-0 py-0 text-2xs font-semibold">
                      {badge.label}
                    </Badge>
                  )}
                  <span className="truncate font-mono text-xs font-medium">{fileName}</span>
                </span>
                <DiffCountStat additions={f.additions} deletions={f.deletions} />
              </div>
              {dirName && (
                <div className="mt-0.5 truncate pl-5.5 font-mono text-2xs text-muted-foreground" title={dirName}>
                  {dirName}
                </div>
              )}
            </PaneItem>
          );
        })}
      </div>

      <div className="flex min-w-0 flex-1 flex-col">
        {activeFile && (
          <>
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-3.5 py-2">
              <div className="flex min-w-0 items-center gap-2">
                <FileCode2 className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="truncate font-mono text-xs font-medium text-foreground">{activeFile.path}</span>
                <DiffCountStat additions={activeFile.additions} deletions={activeFile.deletions} />
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {onLineComment && activeFile.unifiedDiff !== null && (
                  <span className="text-2xs text-muted-foreground">在行号上点击可评论</span>
                )}
                {activeFile.unifiedDiff && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => copy(activeFile.unifiedDiff!)}
                    className="h-6 px-2 text-2xs"
                  >
                    {copied ? (
                      <>
                        <Check className="size-3 text-success-subtle-foreground" />
                        已复制
                      </>
                    ) : (
                      <>
                        <Copy className="size-3" />
                        复制补丁
                      </>
                    )}
                  </Button>
                )}
                {revert && activeFile.fromGit && (
                  <Button
                    type="button"
                    variant={revert.confirmPath === activeFile.path ? 'destructive' : 'outline'}
                    size="sm"
                    data-testid="git-revert-file-btn"
                    onClick={() => revert.onRevert(activeFile)}
                    disabled={revert.revertingPath === activeFile.path}
                    className="h-6 px-2 text-2xs"
                  >
                    <RotateCcw className="size-3" />
                    {revert.revertingPath === activeFile.path
                      ? '还原中…'
                      : revert.confirmPath === activeFile.path
                        ? '再点确认撤回'
                        : '撤回文件'}
                  </Button>
                )}
              </div>
            </div>
            {activeFile.unifiedDiff !== null ? (
              <div className="min-h-0 flex-1 overflow-auto">
                <CodeDiffViewer
                  key={viewerKey}
                  filePath={activeFile.path}
                  unifiedDiff={activeFile.unifiedDiff}
                  diffStyle={layout}
                  lineNotes={lineNotes}
                  onLineComment={onLineComment}
                />
              </div>
            ) : (
              <EmptyState>
                文件 <code className="font-mono">{activeFile.path}</code> 暂无文本补丁内容（可能为二进制文件、补丁过大或仅上报路径）
              </EmptyState>
            )}
          </>
        )}
      </div>
    </div>
  );
}
