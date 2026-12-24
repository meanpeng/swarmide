import { useEffect, useState } from 'react';
import { AlertTriangle, ChevronRight, Folder, GitFork, X } from '@/lib/icons';
import type { GitWorkspaceStatus } from '@swarmide/shared';
import { Button, Switch } from '@/components/ui';
import { shortenPath } from '../../lib/avatars';
import { useSwarmActions, useSwarmControllers } from '../../store/SwarmContext';
import { isTaskBusy } from '../../store/taskState';
import { useShallowSwarm } from '../useShallowSelector';

/** Project of the new task, on the composer's lower edge. Without one the task is a pure chat. */
export function DraftProjectBar() {
  const { updateDraftConfig } = useSwarmActions();
  const ctl = useSwarmControllers();
  const { client, projectDir, isolatedWorktree } = useShallowSwarm((s) => ({
    client: s.client,
    projectDir: s.draftConfig.projectDir ?? null,
    isolatedWorktree: Boolean(s.draftConfig.isolatedWorktree),
  }));
  const dir = projectDir ? shortenPath(projectDir) : null;
  const [probe, setProbe] = useState<{ dir: string; status: GitWorkspaceStatus | null; error: boolean } | null>(null);

  useEffect(() => {
    if (!client || !projectDir) {
      setProbe(null);
      return;
    }
    let cancelled = false;
    void ctl.git.status({ projectDir }).then(
      (status) => {
        if (!cancelled) setProbe({ dir: projectDir, status, error: false });
      },
      () => {
        if (!cancelled) setProbe({ dir: projectDir, status: null, error: true });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [client, ctl, projectDir]);

  const currentProbe = projectDir && probe?.dir === projectDir ? probe : null;
  const gitStatus = currentProbe?.status ?? null;
  const canIsolate = Boolean(gitStatus?.isGitRepo && gitStatus.headSha);
  const unavailableReason = currentProbe
    ? currentProbe.error
      ? '无法检测 Git 状态'
      : !gitStatus?.isGitRepo
        ? '非 Git 项目不可用'
        : !gitStatus.headSha
          ? '仓库尚无提交，请先做出初始提交'
          : null
    : null;

  useEffect(() => {
    if (currentProbe && !canIsolate && isolatedWorktree) {
      updateDraftConfig({ isolatedWorktree: false }, { rememberIsolated: false });
    }
  }, [currentProbe, canIsolate, isolatedWorktree, updateDraftConfig]);

  const checked = canIsolate && isolatedWorktree;
  const targetLabel = gitStatus?.branch && gitStatus.branch !== 'HEAD' ? gitStatus.branch : 'HEAD';

  const pick = async () => {
    const chosen = await window.swarmDesktop?.selectDirectory(projectDir ?? undefined);
    if (chosen) updateDraftConfig({ projectDir: chosen });
  };

  return (
    <div data-dock className="px-1.5 pt-1">
      <div className="flex flex-wrap items-center gap-1.5">
        {dir ? (
          <>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="draft-project-btn"
              onClick={() => void pick()}
              title={projectDir ?? undefined}
              className="h-7 min-w-0 gap-1.5 px-2 text-ui font-normal"
            >
              <Folder className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate">{dir.folderName}</span>
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              onClick={() => updateDraftConfig({ projectDir: null })}
              title="切回纯对话（不绑定目录）"
              aria-label="切回纯对话"
              className="size-6 text-muted-foreground hover:text-foreground"
            >
              <X className="size-3" />
            </Button>
            <div className="ml-auto flex items-center gap-2 pr-1">
              {unavailableReason && (
                <span data-testid="draft-isolated-reason" className="text-xs text-muted-foreground">
                  {unavailableReason}
                </span>
              )}
              {checked && (
                <span
                  data-testid="draft-isolated-target"
                  className="font-mono text-xs text-muted-foreground"
                  title={`从 ${targetLabel} 的当前 HEAD 切出独立工作树`}
                >
                  → {targetLabel}
                </span>
              )}
              <label
                className="inline-flex items-center gap-1.5 text-xs text-muted-foreground select-none"
                title={unavailableReason ?? '开启后主控全部改动落在独立 Git 工作树，不直接修改主目录'}
              >
                <GitFork className="size-3.5 shrink-0" />
                <span>独立工作树</span>
                <Switch
                  aria-label="独立工作树"
                  data-testid="draft-isolated-worktree-switch"
                  disabled={!canIsolate}
                  checked={checked}
                  onCheckedChange={(next) => updateDraftConfig({ isolatedWorktree: next })}
                  className="scale-85"
                />
              </label>
            </div>
          </>
        ) : (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="draft-pick-dir-btn"
            onClick={() => void pick()}
            title="不选目录时为纯对话"
            className="h-7 gap-1.5 px-2 text-ui font-normal text-muted-foreground hover:text-foreground"
          >
            <Folder className="size-3.5" />
            选择项目目录
          </Button>
        )}
      </div>
      {checked && gitStatus && gitStatus.totalFiles > 0 && (
        <div
          role="status"
          data-testid="draft-isolated-dirty-warning"
          className="mt-1 flex items-center gap-1.5 px-2 pb-1 text-xs text-warning-subtle-foreground"
        >
          <AlertTriangle className="size-3.5 shrink-0" />
          <span>主目录有 {gitStatus.totalFiles} 处未提交改动，独立工作树从 HEAD 切出，这些改动不会带进去。</span>
        </div>
      )}
    </div>
  );
}

const MAX_RESUMABLE = 3;

/** Tasks of the chosen project that are still going, so the user can carry on instead of starting over. */
export function DraftResumeList() {
  const { selectTask } = useSwarmActions();
  const { projectDir, tasks } = useShallowSwarm((s) => ({ projectDir: s.draftConfig.projectDir ?? null, tasks: s.tasks }));
  const going = projectDir
    ? tasks.filter((t) => t.projectDir === projectDir && t.status === 'active' && (isTaskBusy(t) || t.todoCount > 0))
    : [];
  if (going.length === 0) return null;
  return (
    <div role="group" aria-label="此项目进行中的任务" className="mx-auto mt-5 w-full max-w-[780px] px-1">
      {going.slice(0, MAX_RESUMABLE).map((task) => (
        <button
          key={task.id}
          type="button"
          title={task.title}
          onClick={() => void selectTask(task.id)}
          className="flex h-10 w-full cursor-pointer items-center gap-3 rounded-xl px-3 text-left text-ui outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/60"
        >
          <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${task.todoCount > 0 ? 'bg-warning' : 'bg-success'}`} />
          <span className="min-w-0 flex-1 truncate">{task.title}</span>
          <span className={task.todoCount > 0 ? 'text-warning-subtle-foreground' : 'text-muted-foreground'}>
            {task.todoCount > 0 ? '等你处理' : '进行中'}
          </span>
          <ChevronRight aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
        </button>
      ))}
    </div>
  );
}
