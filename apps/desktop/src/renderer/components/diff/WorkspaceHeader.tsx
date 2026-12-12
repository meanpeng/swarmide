import { useState, type ReactNode } from 'react';
import { FolderGit2, GitCommitHorizontal } from 'lucide-react';
import type { AbsPath, TaskId } from '@swarmide/shared';
import { Button, Input } from '@/components/ui';
import { useSwarmActions, useSwarmControllers } from '../../store/SwarmContext';
import { GitRemoteBar } from '../GitRemoteBar';
import { errorMessage } from '../shared';

/**
 * Head of the main workspace on the Diff page: what is uncommitted, the remote bar and a commit box.
 * `onChanged` refreshes git status after a commit, pull or push.
 */
export function WorkspaceHeader({
  taskId,
  projectDir,
  branch,
  isGitRepo,
  fileCount,
  gitFileCount,
  onChanged,
  actions,
}: {
  taskId: TaskId | null;
  projectDir: AbsPath | null;
  branch: string | null;
  isGitRepo: boolean;
  fileCount: number;
  gitFileCount: number;
  onChanged: () => Promise<void> | void;
  actions?: ReactNode;
}) {
  const { pushNotice } = useSwarmActions();
  const ctl = useSwarmControllers();
  const [message, setMessage] = useState('');
  const [committing, setCommitting] = useState(false);

  const commit = async () => {
    if (!projectDir || !message.trim() || committing) return;
    setCommitting(true);
    try {
      const res = await ctl.git.commit({ projectDir, message: message.trim() });
      setMessage('');
      pushNotice('info', `已提交到 ${res.branch ?? '当前分支'}：${res.summary}`, taskId);
      await onChanged();
    } catch (err) {
      pushNotice('error', `提交失败：${errorMessage(err)}`, taskId);
    } finally {
      setCommitting(false);
    }
  };

  return (
    <div className="shrink-0 border-b border-border">
      <div className="flex items-center justify-between gap-3 px-5 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <FolderGit2 className="size-4 shrink-0 text-muted-foreground" />
          <span className="text-sm font-semibold text-foreground">主工作区未提交改动</span>
          <span className="text-xs text-muted-foreground">{fileCount ? `${fileCount} 个文件` : '干净'}</span>
        </div>
        {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
      </div>
      {isGitRepo && projectDir && (
        <GitRemoteBar projectDir={projectDir} taskId={taskId} branch={branch} onChanged={() => void onChanged()} />
      )}
      {isGitRepo && gitFileCount > 0 && (
        <div
          data-testid="git-commit-bar"
          className="mx-5 mb-3 flex flex-wrap items-center gap-2 rounded-xl border border-border bg-card px-3.5 py-2.5"
        >
          <GitCommitHorizontal className="size-4 shrink-0 text-muted-foreground" />
          <Input
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                void commit();
              }
            }}
            placeholder={`输入提交说明（将暂存并提交当前 ${gitFileCount} 个变更文件，⌘Enter 提交）…`}
            className="min-w-[220px] flex-1"
          />
          <Button
            type="button"
            size="sm"
            data-testid="git-commit-btn"
            onClick={() => void commit()}
            disabled={committing || !message.trim()}
          >
            {committing ? '提交中…' : '提交变更'}
          </Button>
        </div>
      )}
    </div>
  );
}
