import { useCallback, useEffect, useState } from 'react';
import { FolderGit2, RefreshCw } from '@/lib/icons';
import type { AbsPath, GitInitPreviewResult, TaskId } from '@swarmide/shared';
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
} from '@/components/ui';
import { useSwarmActions, useSwarmControllers } from '../../store/SwarmContext';
import { errorMessage, isRpcConflict } from '../shared';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function EnableGitDialog({
  open,
  onOpenChange,
  projectDir,
  taskId,
  isUnbornRepo,
  onEnabled,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectDir: AbsPath;
  taskId: TaskId | null;
  isUnbornRepo: boolean;
  onEnabled: () => Promise<void> | void;
}) {
  const ctl = useSwarmControllers();
  const { pushNotice } = useSwarmActions();
  const [preview, setPreview] = useState<GitInitPreviewResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsRePreview, setNeedsRePreview] = useState(false);
  const [selectedLargeFiles, setSelectedLargeFiles] = useState<Set<string>>(() => new Set());

  const loadPreview = useCallback(async () => {
    setLoading(true);
    setError(null);
    setNeedsRePreview(false);
    setSelectedLargeFiles(new Set());
    try {
      const res = await ctl.git.initPreview({ projectDir });
      setPreview(res);
    } catch (err) {
      setPreview(null);
      setError(`预检失败：${errorMessage(err)}`);
    } finally {
      setLoading(false);
    }
  }, [ctl, projectDir]);

  useEffect(() => {
    if (open) void loadPreview();
  }, [open, loadPreview]);

  const toggleLargeFile = (filePath: string) => {
    setSelectedLargeFiles((prev) => {
      const next = new Set(prev);
      if (next.has(filePath)) next.delete(filePath);
      else next.add(filePath);
      return next;
    });
  };

  const handleConfirm = async () => {
    if (!preview?.canEnable || applying) return;
    setApplying(true);
    setError(null);
    setNeedsRePreview(false);
    try {
      const res = await ctl.git.initApply({
        projectDir,
        previewToken: preview.previewToken,
        ...(selectedLargeFiles.size > 0 ? { includeLargeFiles: [...selectedLargeFiles] } : {}),
      });
      pushNotice('info', `已启用 Git 并建立初始提交（${res.branch} · ${res.commitSha.slice(0, 7)}）`, taskId);
      onOpenChange(false);
      await onEnabled();
    } catch (err) {
      const msg = errorMessage(err);
      setError(msg);
      if (isRpcConflict(err)) setNeedsRePreview(true);
      pushNotice('error', `启用 Git 失败：${msg}`, taskId);
    } finally {
      setApplying(false);
    }
  };

  const effectiveUnborn = preview ? preview.state === 'unborn_repo' : isUnbornRepo;

  return (
    <Dialog open={open} onOpenChange={(next) => (!applying ? onOpenChange(next) : undefined)}>
      <DialogContent data-testid="enable-git-dialog" className="max-h-[85vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FolderGit2 className="size-4 text-muted-foreground" />
            {effectiveUnborn ? '建立初始提交并启用 Git 能力' : '为当前项目启用 Git'}
          </DialogTitle>
          <DialogDescription>
            {effectiveUnborn
              ? '当前目录已执行过 git init 但尚无提交。确认后将补充 .gitignore 并建立初始提交（不添加远端、不推送），同目录下的未归档任务将立即恢复为 Git 模式。'
              : '确认后将在当前目录执行 git init、生成/补充 .gitignore 并建立初始提交（不添加远端、不推送），同目录下的未归档任务将立即恢复为 Git 模式。'}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 text-xs">
          <div className="rounded-lg bg-muted px-3 py-2 font-mono text-2xs text-muted-foreground break-all">{projectDir}</div>

          {loading && (
            <EmptyState data-testid="enable-git-loading" className="py-6">
              正在扫描目录并生成预检报告…
            </EmptyState>
          )}

          {error && (
            <Alert variant="destructive" data-testid="enable-git-error">
              <AlertDescription className="text-xs text-destructive-subtle-foreground">{error}</AlertDescription>
            </Alert>
          )}

          {!loading && preview && !preview.canEnable && (
            <Alert variant="destructive" data-testid="enable-git-blocked">
              <AlertDescription className="text-xs text-destructive-subtle-foreground">
                {preview.blockedReason ?? '当前目录无法启用 Git'}
              </AlertDescription>
            </Alert>
          )}

          {!loading && preview?.canEnable && (
            <>
              <div data-testid="enable-git-summary" className="space-y-1.5 rounded-lg border border-border p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-foreground">将纳入初始提交</span>
                  <Badge variant="secondary">
                    {preview.emptyInitialCommit
                      ? '空提交'
                      : `${preview.scanTruncated ? '至少 ' : ''}${preview.includedFileCount} 个文件 · ${formatBytes(preview.includedTotalBytes)}`}
                  </Badge>
                </div>
                {preview.emptyInitialCommit && (
                  <p className="text-muted-foreground">目录中暂无可提交的文件，将创建一个空的初始提交以启用工作树与 Diff 能力。</p>
                )}
                {preview.scanTruncated && (
                  <p data-testid="enable-git-truncated" className="text-warning-subtle-foreground">
                    {preview.scanTruncatedReason ?? '目录内容超过扫描上限，以上为已扫描部分的统计下界。'}
                  </p>
                )}
              </div>

              {preview.suggestedGitignoreEntries.length > 0 && (
                <div className="space-y-1.5 rounded-lg border border-border p-3">
                  <div className="font-medium text-foreground">
                    {preview.hasExistingGitignore ? '将向现有 .gitignore 追加条目（不修改原有内容）' : '将新建 .gitignore 并写入条目'}
                  </div>
                  <pre
                    data-testid="enable-git-gitignore"
                    className="max-h-28 overflow-y-auto rounded bg-muted px-2.5 py-1.5 font-mono text-2xs text-foreground"
                  >
                    {preview.suggestedGitignoreEntries.join('\n')}
                  </pre>
                </div>
              )}

              {(preview.excludedCredentials.length > 0 || preview.excludedArtifacts.length > 0 || preview.nestedRepos.length > 0) && (
                <div className="space-y-2 rounded-lg border border-border p-3">
                  <div className="font-medium text-foreground">将排除的内容</div>
                  {preview.excludedCredentials.length > 0 && (
                    <div>
                      <div className="mb-1 flex items-center gap-1.5 text-muted-foreground">
                        <span>凭证与密钥文件</span>
                        <Badge variant="warning" className="px-1.5 py-0">
                          一律排除
                        </Badge>
                      </div>
                      <div data-testid="enable-git-credentials" className="flex flex-wrap gap-1">
                        {preview.excludedCredentials.slice(0, 20).map((item) => (
                          <span key={item} className="rounded bg-muted px-1.5 py-0.5 font-mono text-2xs">
                            {item}
                          </span>
                        ))}
                        {preview.excludedCredentials.length > 20 && (
                          <span className="text-muted-foreground">等共 {preview.excludedCredentials.length} 项</span>
                        )}
                      </div>
                    </div>
                  )}
                  {preview.excludedArtifacts.length > 0 && (
                    <div>
                      <div className="mb-1 text-muted-foreground">依赖与构建产物</div>
                      <div data-testid="enable-git-artifacts" className="flex flex-wrap gap-1">
                        {preview.excludedArtifacts.slice(0, 20).map((item) => (
                          <span key={item} className="rounded bg-muted px-1.5 py-0.5 font-mono text-2xs">
                            {item}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                  {preview.nestedRepos.length > 0 && (
                    <div>
                      <div className="mb-1 text-muted-foreground">嵌套 Git 仓库（写入 .gitignore 排除，不提交为子模块）</div>
                      <div data-testid="enable-git-nested" className="flex flex-wrap gap-1">
                        {preview.nestedRepos.map((repo) => (
                          <span key={repo.path} className="rounded bg-muted px-1.5 py-0.5 font-mono text-2xs">
                            {repo.path}/
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {preview.largeFiles.length > 0 && (
                <div data-testid="enable-git-large-files" className="space-y-1.5 rounded-lg border border-border p-3">
                  <div className="font-medium text-foreground">
                    超过 {formatBytes(preview.largeFileThresholdBytes)} 的大文件（默认排除，勾选可纳入）
                  </div>
                  <div className="max-h-32 space-y-1 overflow-y-auto">
                    {preview.largeFiles.map((file) => (
                      <label key={file.path} className="flex cursor-pointer items-center gap-2 rounded px-1 py-0.5 hover:bg-accent">
                        <input
                          type="checkbox"
                          checked={selectedLargeFiles.has(file.path)}
                          disabled={applying}
                          onChange={() => toggleLargeFile(file.path)}
                        />
                        <span className="min-w-0 flex-1 truncate font-mono text-2xs">{file.path}</span>
                        <span className="shrink-0 tabular-nums text-muted-foreground">{formatBytes(file.sizeBytes)}</span>
                      </label>
                    ))}
                  </div>
                </div>
              )}

              {preview.notes.length > 0 && (
                <ul className="list-disc space-y-1 pl-4 text-muted-foreground">
                  {preview.notes.map((note) => (
                    <li key={note}>{note}</li>
                  ))}
                </ul>
              )}
            </>
          )}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" disabled={applying} onClick={() => onOpenChange(false)}>
            取消
          </Button>
          {(needsRePreview || (!loading && error)) && (
            <Button
              type="button"
              variant="secondary"
              data-testid="enable-git-repreview-btn"
              disabled={loading || applying}
              onClick={() => void loadPreview()}
            >
              <RefreshCw className="mr-1.5 size-3.5" />
              重新预检
            </Button>
          )}
          <Button
            type="button"
            data-testid="enable-git-confirm-btn"
            disabled={loading || applying || !preview?.canEnable || needsRePreview}
            onClick={() => void handleConfirm()}
          >
            {applying ? '正在启用 Git…' : effectiveUnborn ? '确认建立初始提交' : '确认启用 Git'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
