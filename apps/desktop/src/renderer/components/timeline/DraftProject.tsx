import { ChevronRight, Folder, X } from '@/lib/icons';
import { Button } from '@/components/ui';
import { shortenPath } from '../../lib/avatars';
import { useSwarmActions } from '../../store/SwarmContext';
import { isTaskBusy } from '../../store/taskState';
import { useShallowSwarm } from '../useShallowSelector';

/** Project of the new task, on the composer's lower edge. Without one the task is a pure chat. */
export function DraftProjectBar() {
  const { updateDraftConfig } = useSwarmActions();
  const { projectDir } = useShallowSwarm((s) => ({ projectDir: s.draftConfig.projectDir ?? null }));
  const dir = projectDir ? shortenPath(projectDir) : null;

  const pick = async () => {
    const chosen = await window.swarmDesktop?.selectDirectory(projectDir ?? undefined);
    if (chosen) updateDraftConfig({ projectDir: chosen });
  };

  return (
    <div data-dock className="flex items-center px-1.5 pt-1">
      {dir ? (
        <>
          <Button
            type="button"
            variant="ghost"
            size="sm"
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
