import { useWorkspaceValue } from './workspaceMemory';
import { useState, type ReactNode } from 'react';
import { FolderGit2 } from '@/lib/icons';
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
  isolatedTargetBranch,
  fileCount,
  gitFileCount,
  visible,
  paths,
  selectAll,
  onChanged,
  actions,
}: {
  taskId: TaskId | null;
  projectDir: AbsPath | null;
  branch: string | null;
  isGitRepo: boolean;
  isolatedTargetBranch?: string | null;
  fileCount: number;
  gitFileCount: number;
  visible: number;
  paths?: string[];
  selectAll: (all: boolean) => void;
  onChanged: () => Promise<void> | void;
  actions?: ReactNode;
}) {
  const { pushNotice } = useSwarmActions();
  const ctl = useSwarmControllers();
  const [message, setMessage, getMessage] = useWorkspaceValue('commit:' + taskId + ':' + projectDir, '');
  const [committing, setCommitting] = useState(false);

  const count = paths?.length ?? gitFileCount;
  const commit = async () => {
    if (!count || !projectDir || !message.trim() || committing) return;
    setCommitting(true);
    try {
      const res = await ctl.git.commit({ projectDir, message: message.trim(), ...(paths ? { paths } : {}) });
      if (getMessage() === message) setMessage('');
      selectAll(true);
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
          <span className="text-sm font-semibold text-foreground">未提交的改动</span>
          <span className="text-xs text-muted-foreground">
            {gitFileCount > visible
              ? '共 ' + gitFileCount + ' 个，仅展示前 ' + visible + ' 个'
              : fileCount
                ? `${fileCount} 个文件`
                : '干净'}
          </span>
        </div>
        {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
      </div>
      {isGitRepo && gitFileCount > 0 && (
        <div data-testid="git-commit-bar" className="flex items-center gap-2 px-5 pb-2">
          <Input
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                void commit();
              }
            }}
            placeholder={`提交说明，会包含这 ${count} 个文件`}
            title="⌘Enter 提交"
            className="min-w-[220px] flex-1"
          />
          <label className="flex items-center gap-1 text-xs">
            <input type="checkbox" checked={!paths} onChange={(e) => selectAll(e.target.checked)} />
            全选
          </label>
          <Button
            type="button"
            data-testid="git-commit-btn"
            onClick={() => void commit()}
            disabled={!count || committing || !message.trim()}
          >
            {committing ? '提交中…' : `提交 ${count} 个文件`}
          </Button>
        </div>
      )}
      {isolatedTargetBranch ? (
        <div data-testid="workspace-isolated-hint" className="px-5 pb-2.5 text-xs text-muted-foreground">
          当前查看独立工作树（目标分支 <code className="font-mono text-foreground">{isolatedTargetBranch}</code>
          ），确认改动后通过左下角「合入预览」合入目标分支。
        </div>
      ) : (
        isGitRepo &&
        projectDir && <GitRemoteBar projectDir={projectDir} taskId={taskId} branch={branch} onChanged={() => void onChanged()} />
      )}
    </div>
  );
}
