import { Folder, FolderOpen, X } from 'lucide-react';
import type { TaskId, TaskSummary } from '@swarmide/shared';
import { Button } from '@/components/ui';
import { shortenPath } from '../../lib/avatars';

export interface DraftWelcomeProps {
  projectDir: string | null;
  tasks: TaskSummary[];
  onPickDir: () => void;
  onClearDir: () => void;
  onSelectTask: (id: TaskId) => void;
}

export function DraftWelcome({ projectDir, tasks, onPickDir, onClearDir, onSelectTask }: DraftWelcomeProps) {
  const dirInfo = projectDir ? shortenPath(projectDir) : null;
  const inProgress = projectDir
    ? tasks.filter((t) => t.projectDir === projectDir && t.status === 'active' && (t.anyRunning || t.todoCount > 0))
    : [];
  return (
    <div data-testid="draft-welcome" className="flex flex-col items-center px-6 pb-6 select-none">
      <div className="max-w-[480px] w-full text-center space-y-5">
        <div className="space-y-2">
          <h2 className="text-2xl font-semibold tracking-tight text-foreground">今天想做点什么？</h2>
          <p className="text-ui text-muted-foreground leading-relaxed">直接发消息开始单聊；需要多人分工或交叉审查时，告诉主控即可按需发起招聘计划。</p>
        </div>
        <div className="flex items-center justify-center">
          {dirInfo ? (
            <div className="inline-flex items-center gap-1.5 rounded-full border border-border bg-muted pl-3 pr-1.5 py-1 text-xs text-foreground">
              <Folder className="size-3.5 text-muted-foreground shrink-0" />
              <button type="button" onClick={onPickDir} className="hover:text-info-subtle-foreground transition-colors cursor-pointer truncate max-w-[260px] rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/60" title={projectDir ?? undefined}>
                <span className="font-medium">{dirInfo.folderName}</span>
                <span className="text-muted-foreground ml-1.5">{dirInfo.displayPath}</span>
              </button>
              <Button type="button" variant="ghost" size="icon-sm" onClick={onClearDir} className="size-5 rounded-full text-muted-foreground hover:text-foreground" title="切回纯对话（不绑定目录）">
                <X className="size-3" />
              </Button>
            </div>
          ) : (
            <Button type="button" variant="outline" size="sm" data-testid="draft-pick-dir-btn" onClick={onPickDir} className="rounded-full px-3.5 text-xs text-muted-foreground hover:text-foreground">
              <FolderOpen className="size-3.5 text-muted-foreground" /><span>纯对话模式 · 点击绑定项目目录</span>
            </Button>
          )}
        </div>
        {inProgress.length > 0 && (
          <div className="space-y-1.5 text-xs text-muted-foreground" aria-label="此工作区进行中的会话">
            <p>该工作区已有会话在处理，可以打开原会话继续。</p>
            {inProgress.map((task) => (
              <Button key={task.id} type="button" variant="link" size="sm" className="mx-auto block h-auto max-w-full truncate p-0 text-xs text-info-subtle-foreground" title={task.title} onClick={() => onSelectTask(task.id)}>
                {task.title}
              </Button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
