import type { Editor } from '@tiptap/react';
import { FileCode2 } from 'lucide-react';
import { BACKEND_LABEL, type MentionCandidate, type SlashCommandItem, type Task, type WorkspaceFileEntry } from '@swarmide/shared';
import { Button } from '@/components/ui';
import { cn } from '@/lib/utils';
import type { PrimaryNav } from '../../store/SwarmContext';
import { SeatAvatar, formatModelShortName, formatRuntimeLabel } from '../../lib/avatars';
import type { TriggerState } from './SeatMentionNode';

export interface ComposerTriggerPopupsProps {
  editor: Editor | null; task: Task | null; switchingTask: boolean; effectiveProjectDir: string | null;
  mentionPopupOpen: boolean; scopedCandidates: MentionCandidate[]; filteredCandidates: MentionCandidate[];
  fileTrigger: TriggerState; filesLoading: boolean; filteredFiles: WorkspaceFileEntry[];
  slashTrigger: TriggerState; filteredSlash: SlashCommandItem[]; selectedIndex: number;
  onSelectIndex: (index: number) => void;
  onInsertCandidate: (ed: Editor, candidate: MentionCandidate) => void;
  onInsertFileEntry: (ed: Editor, entry: WorkspaceFileEntry) => void;
  onExecuteSlashCommand: (ed: Editor, cmd: SlashCommandItem) => Promise<void>;
  onCloseMention: () => void; onNavigateRoles: (nav: PrimaryNav) => void;
}

const POPUP_CLS = 'absolute bottom-full left-0 right-0 mb-2.5 z-30 rounded-xl border border-border bg-popover p-1.5 shadow-lg max-h-[296px] overflow-y-auto';

export function ComposerTriggerPopups({
  editor, task, switchingTask, effectiveProjectDir, mentionPopupOpen, scopedCandidates, filteredCandidates,
  fileTrigger, filesLoading, filteredFiles, slashTrigger, filteredSlash, selectedIndex, onSelectIndex,
  onInsertCandidate, onInsertFileEntry, onExecuteSlashCommand, onCloseMention, onNavigateRoles,
}: ComposerTriggerPopupsProps) {
  return (
    <>
      {mentionPopupOpen && (
        <div role="listbox" aria-label={task ? '本任务已雇佣职位列表' : '工作区已雇佣职位列表'} data-testid="mention-popup" className={POPUP_CLS}>
          {filteredCandidates.length > 0 ? (
            filteredCandidates.map((cand, index) => {
              const rt = formatRuntimeLabel(cand.runtime);
              return (
                <Button
                  key={cand.seatId}
                  type="button"
                  variant="ghost"
                  role="option"
                  aria-selected={index === selectedIndex}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => editor && onInsertCandidate(editor, cand)}
                  onMouseEnter={() => onSelectIndex(index)}
                  className={cn(
                    'h-auto w-full justify-between gap-3 rounded-md px-2.5 py-2 text-left font-normal',
                    index === selectedIndex ? 'bg-accent' : 'hover:bg-accent/60',
                  )}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <SeatAvatar handle={cand.handle} size={22} runtime={cand.runtime} />
                    <span className="text-ui font-semibold text-foreground shrink-0">{cand.handle}</span>
                    <span className="text-xs text-muted-foreground truncate">{formatModelShortName(cand.modelId)} · {BACKEND_LABEL[cand.backend]}</span>
                  </div>
                  <span className="flex items-center gap-1.5 shrink-0 text-2xs text-muted-foreground">
                    <span className={cn('h-1.5 w-1.5 rounded-full', rt.dotClass)} /><span>{rt.text}</span>
                  </span>
                </Button>
              );
            })
          ) : (
            <div data-testid="mention-empty-hint" className="px-3.5 py-4 text-center space-y-1.5">
              <div className="text-ui font-medium text-foreground">{task ? '本任务尚未雇佣职位' : '当前工作区暂无已雇佣职位'}</div>
              <div className="text-2xs text-muted-foreground">如需引用项目文件，请输入 #。</div>
              {scopedCandidates.length === 0 && (
                <Button type="button" variant="outline" size="sm" onMouseDown={(e) => e.preventDefault()} onClick={() => { onCloseMention(); onNavigateRoles('roles'); }} className="h-7 px-2.5 text-2xs">
                  查看人才库与职位总览
                </Button>
              )}
            </div>
          )}
        </div>
      )}

      {fileTrigger.open && !switchingTask && (
        <div role="listbox" aria-label="项目文件引用列表" data-testid="file-picker-popup" className={POPUP_CLS}>
          <div className="px-2.5 py-1 text-2xs text-muted-foreground flex items-center justify-between">
            <span>引用项目文件（输入文件名模糊匹配）</span>
            {effectiveProjectDir && <span className="font-mono text-2xs truncate max-w-[260px]">{effectiveProjectDir.split('/').pop()}</span>}
          </div>
          {!effectiveProjectDir ? (
            <div className="px-3.5 py-4 text-center text-xs text-muted-foreground">当前为纯对话模式，未绑定项目目录；先绑定目录即可用 `#` 引用项目文件，或直接拖文件进来。</div>
          ) : filesLoading ? (
            <div className="px-3.5 py-4 text-center text-xs text-muted-foreground">正在索引项目文件…</div>
          ) : filteredFiles.length === 0 ? (
            <div className="px-3.5 py-4 text-center text-xs text-muted-foreground">未找到匹配「{fileTrigger.query}」的文件</div>
          ) : (
            filteredFiles.map((file, idx) => {
              const name = file.path.split('/').pop() ?? file.path;
              const dir = file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) : '';
              return (
                <Button
                  key={file.path}
                  type="button"
                  variant="ghost"
                  role="option"
                  aria-selected={idx === selectedIndex}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => editor && onInsertFileEntry(editor, file)}
                  onMouseEnter={() => onSelectIndex(idx)}
                  className={cn(
                    'h-auto w-full justify-between gap-2 rounded-md px-2.5 py-1.5 text-left font-normal',
                    idx === selectedIndex ? 'bg-accent' : 'hover:bg-accent/60',
                  )}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <FileCode2 className="size-3.5 shrink-0 text-info-subtle-foreground" />
                    <span className="text-xs font-medium font-mono text-foreground shrink-0">{name}</span>
                    {dir && <span className="text-2xs font-mono text-muted-foreground truncate">{dir}</span>}
                  </div>
                </Button>
              );
            })
          )}
        </div>
      )}

      {slashTrigger.open && !switchingTask && (
        <div role="listbox" aria-label="斜杠命令列表" data-testid="slash-command-popup" className={POPUP_CLS}>
          <div className="px-2.5 py-1 text-2xs text-muted-foreground">命令 · ↵ 执行</div>
          {filteredSlash.length === 0 ? (
            <div className="px-3.5 py-4 text-center text-xs text-muted-foreground">未找到匹配「/{slashTrigger.query}」的命令</div>
          ) : (
            filteredSlash.map((cmd, idx) => (
              <Button
                key={`${cmd.source}-${cmd.name}`}
                type="button"
                variant="ghost"
                role="option"
                aria-selected={idx === selectedIndex}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => editor && void onExecuteSlashCommand(editor, cmd)}
                onMouseEnter={() => onSelectIndex(idx)}
                className={cn(
                  'h-auto w-full justify-between gap-3 rounded-md px-2.5 py-1.5 text-left font-normal',
                  idx === selectedIndex ? 'bg-accent' : 'hover:bg-accent/60',
                )}
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <span className="font-mono text-xs font-medium text-foreground shrink-0">/{cmd.name}</span>
                  <span className="text-xs text-muted-foreground truncate">{cmd.source === 'builtin' ? cmd.description.replace(/主理/g, '主控') : cmd.description}</span>
                </div>
                {cmd.source !== 'builtin' && (
                  <span className="shrink-0 text-2xs text-muted-foreground">{cmd.source === 'claude' ? 'Claude' : cmd.source === 'agy' ? 'Antigravity' : 'Codex'}</span>
                )}
              </Button>
            ))
          )}
        </div>
      )}
    </>
  );
}
