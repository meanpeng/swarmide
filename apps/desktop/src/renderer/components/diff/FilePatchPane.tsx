import { useState } from 'react';
import { safeLocalStorage } from '../../lib/utils';
import { useWorkspaceValue } from './workspaceMemory';
import { DiffSearch } from './DiffSearch';
import { Check, Copy, FileCode2, RotateCcw } from '@/lib/icons';
import { Button, EmptyState } from '@/components/ui';
import { CodeDiffViewer, type DiffLineNote } from '../CodeDiffViewer';
import { useCopyFeedback } from '../shared';
import { DiffCountStat, type DiffLayout, type RenderableDiffFile } from './diffModel';

export interface FileRevertControl {
  /** Path armed for the second, confirming click. */
  confirmPath: string | null;
  revertingPath: string | null;
  onRevert: (file: RenderableDiffFile) => void;
}

/**
 * Right pane of the Diff page: the selected file's patch. Line comments go to the delivery's author when `onLineComment` is given; workspace files can be reverted when `revert` is.
 */
export function FilePatchPane({
  activeFile,
  layout,
  viewerKey,
  lineNotes,
  onLineComment,
  revert,
}: {
  activeFile: RenderableDiffFile | null;
  layout: DiffLayout;
  /** Remounts the viewer per task / delivery / file so comment drafts never leak across them. */
  viewerKey: string;
  lineNotes: DiffLineNote[];
  onLineComment?: (input: { line: number; lineText: string; comment: string }) => Promise<void>;
  revert?: FileRevertControl;
}) {
  const [finding, setFinding] = useState(false);
  const [ignore, setIgnore] = useState(() => safeLocalStorage()?.getItem('diff.ignore') === 'true');
  const [comment, setComment, getComment] = useWorkspaceValue<{ line: number; lineText: string; text: string } | null>(
    'comment:' + viewerKey,
    null,
  );
  const [copied, copy] = useCopyFeedback(1600);
  return (
    <div data-patch className="flex min-h-0 min-w-0 flex-1 flex-col">
      <DiffSearch onOpen={setFinding} version={layout + ignore + viewerKey + activeFile?.unifiedDiff} />
      {activeFile && (
        <>
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-3.5 py-2">
            <div className="flex min-w-0 items-center gap-2">
              <FileCode2 className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate font-mono text-xs font-medium text-foreground">{activeFile.path}</span>
              <DiffCountStat additions={activeFile.additions} deletions={activeFile.deletions} />
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <label className="text-xs">
                <input
                  type="checkbox"
                  checked={ignore}
                  onChange={(e) => {
                    setIgnore(e.target.checked);
                    safeLocalStorage()?.setItem('diff.ignore', String(e.target.checked));
                  }}
                />{' '}
                忽略空白
              </label>
              {onLineComment && activeFile.unifiedDiff !== null && (
                <span className="text-xs text-muted-foreground">在行号上点击可评论</span>
              )}
              {activeFile.unifiedDiff && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => copy(activeFile.unifiedDiff!)}
                  className="h-6 px-2 text-xs"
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
                  className="h-6 px-2 text-xs"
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
                draft={{
                  comment,
                  setComment: (next) => {
                    if (next || getComment() === comment) setComment(next);
                  },
                  workspace: !!revert,
                }}
                ignoreWhitespace={ignore}
                finding={finding}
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
  );
}
