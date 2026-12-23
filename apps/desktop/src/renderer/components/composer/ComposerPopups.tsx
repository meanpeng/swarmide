import type { ReactNode } from 'react';
import type { Editor } from '@tiptap/react';
import { FileCode2 } from '@/lib/icons';
import { BACKEND_LABEL, type MentionCandidate, type SlashCommandItem, type Task, type WorkspaceFileEntry } from '@swarmide/shared';
import { Button, EmptyState } from '@/components/ui';
import { cn } from '@/lib/utils';
import type { PrimaryNav } from '../../store/SwarmContext';
import { SeatAvatar, formatModelShortName, formatRuntimeLabel } from '../../lib/avatars';
import type { TriggerState } from './SeatMentionNode';

export interface ComposerTriggerPopupsProps {
  editor: Editor | null;
  task: Task | null;
  switchingTask: boolean;
  effectiveProjectDir: string | null;
  mentionPopupOpen: boolean;
  scopedCandidates: MentionCandidate[];
  filteredCandidates: MentionCandidate[];
  fileTrigger: TriggerState;
  filesLoading: boolean;
  filteredFiles: WorkspaceFileEntry[];
  slashTrigger: TriggerState;
  filteredSlash: SlashCommandItem[];
  selectedIndex: number;
  onSelectIndex: (index: number) => void;
  onInsertCandidate: (ed: Editor, candidate: MentionCandidate) => void;
  onInsertFileEntry: (ed: Editor, entry: WorkspaceFileEntry) => void;
  onExecuteSlashCommand: (ed: Editor, cmd: SlashCommandItem) => Promise<void>;
  onCloseMention: () => void;
  onNavigateRoles: (nav: PrimaryNav) => void;
}

const POPUP_CLS =
  'absolute bottom-full left-0 right-0 z-30 mb-2.5 max-h-[296px] overflow-y-auto rounded-xl border border-border bg-popover p-1.5 shadow-lg';

function PopupOption({
  selected,
  onHover,
  onPick,
  className,
  children,
}: {
  selected: boolean;
  onHover: () => void;
  onPick: () => void;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      role="option"
      aria-selected={selected}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onPick}
      onMouseEnter={onHover}
      className={cn(
        'h-auto w-full justify-between rounded-md px-2.5 text-left font-normal',
        selected ? 'bg-accent' : 'hover:bg-accent',
        className,
      )}
    >
      {children}
    </Button>
  );
}

export function ComposerTriggerPopups({
  editor,
  task,
  switchingTask,
  effectiveProjectDir,
  mentionPopupOpen,
  scopedCandidates,
  filteredCandidates,
  fileTrigger,
  filesLoading,
  filteredFiles,
  slashTrigger,
  filteredSlash,
  selectedIndex,
  onSelectIndex,
  onInsertCandidate,
  onInsertFileEntry,
  onExecuteSlashCommand,
  onCloseMention,
  onNavigateRoles,
}: ComposerTriggerPopupsProps) {
  return (
    <>
      {mentionPopupOpen && (
        <div
          role="listbox"
          aria-label={task ? '本任务已雇佣成员列表' : '工作区已雇佣成员列表'}
          data-testid="mention-popup"
          className={POPUP_CLS}
        >
          {filteredCandidates.length > 0 ? (
            filteredCandidates.map((cand, index) => {
              const rt = formatRuntimeLabel(cand.runtime);
              return (
                <PopupOption
                  key={cand.seatId}
                  selected={index === selectedIndex}
                  onHover={() => onSelectIndex(index)}
                  onPick={() => editor && onInsertCandidate(editor, cand)}
                  className="gap-3 py-2"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <SeatAvatar handle={cand.handle} size={22} runtime={cand.runtime} />
                    <span className="shrink-0 text-ui font-semibold text-foreground">{cand.handle}</span>
                    <span className="truncate text-xs text-muted-foreground">
                      {formatModelShortName(cand.modelId)} · {BACKEND_LABEL[cand.backend]}
                    </span>
                  </div>
                  <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                    <span className={cn('h-1.5 w-1.5 rounded-full', rt.dotClass)} />
                    <span>{rt.text}</span>
                  </span>
                </PopupOption>
              );
            })
          ) : (
            <div data-testid="mention-empty-hint" className="space-y-1.5 px-3.5 py-4 text-center">
              <div className="text-ui font-medium text-foreground">{task ? '本任务尚未雇佣成员' : '当前工作区暂无已雇佣成员'}</div>
              <div className="text-xs text-muted-foreground">如需引用项目文件，请输入 #。</div>
              {!scopedCandidates.length && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    onCloseMention();
                    onNavigateRoles('roles');
                  }}
                  className="h-7 px-2.5 text-xs"
                >
                  查看人才库与成员总览
                </Button>
              )}
            </div>
          )}
        </div>
      )}

      {fileTrigger.open && !switchingTask && (
        <div role="listbox" aria-label="项目文件引用列表" data-testid="file-picker-popup" className={POPUP_CLS}>
          <div className="flex items-center justify-between px-2.5 py-1 text-xs text-muted-foreground">
            <span>引用项目文件（输入文件名模糊匹配）</span>
            {effectiveProjectDir && (
              <span className="max-w-[260px] truncate font-mono text-xs">{effectiveProjectDir.split('/').pop()}</span>
            )}
          </div>
          {!effectiveProjectDir ? (
            <EmptyState variant="popup">当前为纯对话模式，未绑定项目目录；先绑定目录即可用 `#` 引用项目文件，或直接拖文件进来。</EmptyState>
          ) : filesLoading && !filteredFiles.length ? (
            <EmptyState variant="popup">正在索引项目文件…</EmptyState>
          ) : !filteredFiles.length ? (
            <EmptyState variant="popup">未找到匹配「{fileTrigger.query}」的文件</EmptyState>
          ) : (
            filteredFiles.map((file, idx) => {
              const name = file.path.split('/').pop() ?? file.path;
              const dir = file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) : '';
              return (
                <PopupOption
                  key={file.path}
                  selected={idx === selectedIndex}
                  onHover={() => onSelectIndex(idx)}
                  onPick={() => editor && onInsertFileEntry(editor, file)}
                  className="gap-2 py-1.5"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <FileCode2 className="size-3.5 shrink-0 text-info-subtle-foreground" />
                    <span className="shrink-0 font-mono text-xs font-medium text-foreground">{name}</span>
                    {dir && <span className="truncate font-mono text-xs text-muted-foreground">{dir}</span>}
                  </div>
                </PopupOption>
              );
            })
          )}
        </div>
      )}

      {slashTrigger.open && !switchingTask && (
        <div role="listbox" aria-label="斜杠命令列表" data-testid="slash-command-popup" className={POPUP_CLS}>
          <div className="px-2.5 py-1 text-xs text-muted-foreground">命令 · ↵ 执行</div>
          {!filteredSlash.length ? (
            <EmptyState variant="popup">未找到匹配「/{slashTrigger.query}」的命令</EmptyState>
          ) : (
            filteredSlash.map((cmd, idx) => (
              <PopupOption
                key={`${cmd.source}-${cmd.name}`}
                selected={idx === selectedIndex}
                onHover={() => onSelectIndex(idx)}
                onPick={() => editor && void onExecuteSlashCommand(editor, cmd)}
                className="gap-3 py-1.5"
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <span className="shrink-0 font-mono text-xs font-medium text-foreground">/{cmd.name}</span>
                  <span className="truncate text-xs text-muted-foreground">
                    {cmd.source === 'builtin' ? cmd.description.replace(/主理/g, '主控') : cmd.description}
                  </span>
                </div>
                {cmd.source !== 'builtin' && (
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {cmd.source === 'claude' ? 'Claude' : cmd.source === 'agy' ? 'Antigravity' : 'Codex'}
                  </span>
                )}
              </PopupOption>
            ))
          )}
        </div>
      )}
    </>
  );
}
