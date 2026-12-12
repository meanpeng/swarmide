import { deriveCandidatesFromSeats } from '@swarmide/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Editor } from '@tiptap/react';
import fuzzysort from 'fuzzysort';
import type {
  DraftAttachment,
  KernelClient,
  MentionCandidate,
  ModelRef,
  Seat,
  SeatId,
  SlashCommandItem,
  Task,
  TaskId,
  TaskSnapshot,
  WorkspaceFileEntry,
} from '@swarmide/shared';
import { useSwarmControllers, type CenterTab } from '../../store/SwarmContext';
import { filterMentionCandidates, matchFileTrigger, matchMentionTrigger, matchSlashTrigger } from '../../lib/composerUtils';
import { CLOSED_TRIGGER, IMAGE_EXT_RE, type TriggerState } from './SeatMentionNode';

export interface UseComposerTriggersParams {
  client: KernelClient | null;
  activeTaskId: TaskId | null;
  task: Task | null;
  snapshot: Pick<TaskSnapshot, 'task' | 'seats'> | null;
  activeSeat: Seat | null;
  switchingTask: boolean;
  draftMentionCandidates: MentionCandidate[];
  effectiveProjectDir: string | null;
  effectiveModel: ModelRef;
  appendAttachments: (incoming: DraftAttachment[]) => void;
  onClearDraft: () => void;
  startDraftTask: (presetProjectDir?: string | null) => void;
  setCenterTab: (tab: CenterTab) => void;
  compactSeat: (seatId: SeatId) => Promise<void>;
  resetSeatSession: (seatId: SeatId) => Promise<void>;
  pushNotice: (level: 'info' | 'warn' | 'error', message: string, taskId?: TaskId | null) => void;
}

export function useComposerTriggers({
  client,
  activeTaskId,
  task,
  snapshot,
  activeSeat,
  switchingTask,
  draftMentionCandidates,
  effectiveProjectDir,
  effectiveModel,
  appendAttachments,
  onClearDraft,
  startDraftTask,
  setCenterTab,
  compactSeat,
  resetSeatSession,
  pushNotice,
}: UseComposerTriggersParams) {
  const ctl = useSwarmControllers();
  const [mentionTrigger, setMentionTrigger] = useState<TriggerState>(CLOSED_TRIGGER);
  const [fileTrigger, setFileTrigger] = useState<TriggerState>(CLOSED_TRIGGER);
  const [slashTrigger, setSlashTrigger] = useState<TriggerState>(CLOSED_TRIGGER);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [workspaceFiles, setWorkspaceFiles] = useState<WorkspaceFileEntry[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const [slashCommands, setSlashCommands] = useState<SlashCommandItem[]>([]);

  const loadedFilesDirRef = useRef<string | null>(null);
  const mentionTriggerRef = useRef(mentionTrigger);
  mentionTriggerRef.current = mentionTrigger;
  const fileTriggerRef = useRef(fileTrigger);
  fileTriggerRef.current = fileTrigger;
  const slashTriggerRef = useRef(slashTrigger);
  slashTriggerRef.current = slashTrigger;
  const selectedIndexRef = useRef(0);

  const scopedCandidates = useMemo(() => {
    if (switchingTask) return [];
    if (!activeTaskId) return draftMentionCandidates;
    return snapshot?.task.id === activeTaskId ? deriveCandidatesFromSeats(activeTaskId, snapshot.seats) : [];
  }, [activeTaskId, switchingTask, snapshot?.task.id, snapshot?.seats, draftMentionCandidates]);

  const filteredCandidates = useMemo(
    () => filterMentionCandidates(scopedCandidates, mentionTrigger.query),
    [scopedCandidates, mentionTrigger.query],
  );
  const mentionPopupOpen = mentionTrigger.open && !switchingTask && (!mentionTrigger.query || filteredCandidates.length > 0);
  const filteredFiles = useMemo(() => {
    if (!fileTrigger.open) return [];
    const q = fileTrigger.query.trim();
    return q ? fuzzysort.go(q, workspaceFiles, { key: 'path', limit: 12 }).map((r) => r.obj) : workspaceFiles.slice(0, 12);
  }, [fileTrigger.open, fileTrigger.query, workspaceFiles]);
  const filteredSlash = useMemo(() => {
    if (!slashTrigger.open) return [];
    const q = slashTrigger.query.trim();
    return q ? fuzzysort.go(q, slashCommands, { keys: ['name', 'description'], limit: 12 }).map((r) => r.obj) : slashCommands.slice(0, 12);
  }, [slashTrigger.open, slashTrigger.query, slashCommands]);

  const refs = useRef({ mentionPopupOpen, filteredCandidates, filteredFiles, filteredSlash });
  refs.current = { mentionPopupOpen, filteredCandidates, filteredFiles, filteredSlash };

  const activePopupLen = mentionTrigger.open
    ? filteredCandidates.length
    : fileTrigger.open
      ? filteredFiles.length
      : slashTrigger.open
        ? filteredSlash.length
        : 0;
  useEffect(() => {
    setSelectedIndex((idx) => (activePopupLen === 0 ? 0 : Math.min(idx, activePopupLen - 1)));
  }, [activePopupLen]);
  selectedIndexRef.current = selectedIndex;

  useEffect(() => {
    if (
      !fileTrigger.open ||
      !client ||
      !effectiveProjectDir ||
      (loadedFilesDirRef.current === effectiveProjectDir && workspaceFiles.length > 0)
    )
      return;
    let cancelled = false;
    setFilesLoading(true);
    void ctl.workspace
      .listFiles({ projectDir: effectiveProjectDir, limit: 1500 })
      .then((list) => {
        if (!cancelled) {
          loadedFilesDirRef.current = effectiveProjectDir;
          setWorkspaceFiles(list);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setFilesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [fileTrigger.open, client, ctl, effectiveProjectDir, workspaceFiles.length]);

  useEffect(() => {
    if (loadedFilesDirRef.current !== effectiveProjectDir) {
      setWorkspaceFiles([]);
      loadedFilesDirRef.current = null;
    }
  }, [effectiveProjectDir]);

  useEffect(() => {
    if (!slashTrigger.open || !client) return;
    let cancelled = false;
    void ctl.workspace
      .listSlashCommands({ projectDir: effectiveProjectDir, backend: effectiveModel.backend })
      .then((list) => {
        if (!cancelled) setSlashCommands(list);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [slashTrigger.open, client, ctl, effectiveProjectDir, effectiveModel.backend]);

  const setActiveTrigger = useCallback((kind: 'mention' | 'file' | 'slash' | null, state: TriggerState = CLOSED_TRIGGER) => {
    setMentionTrigger(kind === 'mention' ? state : CLOSED_TRIGGER);
    setFileTrigger(kind === 'file' ? state : CLOSED_TRIGGER);
    setSlashTrigger(kind === 'slash' ? state : CLOSED_TRIGGER);
    if (kind) setSelectedIndex(0);
  }, []);
  const closeAllTriggers = useCallback(() => setActiveTrigger(null), [setActiveTrigger]);
  const closeMentionTrigger = useCallback(() => setMentionTrigger(CLOSED_TRIGGER), []);

  const syncTriggersFromSelection = useCallback(
    (ed: Editor) => {
      const { selection } = ed.state;
      if (!selection.empty) {
        closeAllTriggers();
        return;
      }
      const $from = selection.$from,
        blockStart = $from.start();
      const textBefore = $from.parent.textBetween(0, $from.parentOffset, undefined, '\uFFFC');
      if ($from.index(0) === 0 && ed.state.doc.childCount === 1) {
        const m = matchSlashTrigger(textBefore);
        if (m) {
          setActiveTrigger('slash', { open: true, query: m.query, from: blockStart + m.slashIndex, to: selection.from });
          return;
        }
      }
      const mm = matchMentionTrigger(textBefore);
      if (mm) {
        setActiveTrigger('mention', { open: true, query: mm.query, from: blockStart + mm.atIndex, to: selection.from });
        return;
      }
      const fm = matchFileTrigger(textBefore);
      if (fm) {
        setActiveTrigger('file', { open: true, query: fm.query, from: blockStart + fm.hashIndex, to: selection.from });
        return;
      }
      closeAllTriggers();
    },
    [closeAllTriggers, setActiveTrigger],
  );

  const insertCandidate = useCallback((ed: Editor, candidate: MentionCandidate) => {
    const t = mentionTriggerRef.current;
    ed.chain()
      .focus()
      .insertContentAt({ from: t.from, to: t.to }, [
        { type: 'mention', attrs: { id: candidate.seatId, label: candidate.handle, invalid: false } },
        { type: 'text', text: ' ' },
      ])
      .run();
    setMentionTrigger(CLOSED_TRIGGER);
  }, []);

  const insertFileEntry = useCallback(
    (ed: Editor, entry: WorkspaceFileEntry) => {
      const t = fileTriggerRef.current;
      ed.chain().focus().deleteRange({ from: t.from, to: t.to }).run();
      const name = entry.path.split('/').pop() ?? entry.path;
      appendAttachments([
        {
          id: `file_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          kind: IMAGE_EXT_RE.test(name) ? 'image' : 'file',
          name,
          path: entry.absPath,
          relativePath: entry.path,
        },
      ]);
      setFileTrigger(CLOSED_TRIGGER);
    },
    [appendAttachments],
  );

  const executeSlashCommand = useCallback(
    async (ed: Editor, cmd: SlashCommandItem) => {
      setSlashTrigger(CLOSED_TRIGGER);
      if (cmd.action !== 'ui') {
        ed.chain()
          .focus()
          .clearContent()
          .insertContent(cmd.promptTemplate ?? `/${cmd.name} `)
          .run();
        return;
      }
      ed.commands.clearContent(true);
      onClearDraft();
      if (cmd.name === 'new') startDraftTask();
      else if (cmd.name === 'diff') {
        if (task) setCenterTab('diff');
        else pushNotice('info', '创建或打开任务后即可查看 Diff 视图', null);
      } else if (cmd.name === 'board') {
        if (task) setCenterTab('board');
        else pushNotice('info', '创建或打开任务后即可查看任务看板', null);
      } else if (cmd.name === 'compact') {
        if (activeSeat) await compactSeat(activeSeat.id);
        else pushNotice('info', '当前还没有活跃会话可压缩', null);
      } else if (cmd.name === 'clear') {
        if (activeSeat) await resetSeatSession(activeSeat.id);
        else pushNotice('info', '当前处于空白草稿页，无需清空会话', null);
      }
    },
    [activeSeat, compactSeat, onClearDraft, pushNotice, resetSeatSession, setCenterTab, startDraftTask, task],
  );

  const executeSlashRef = useRef(executeSlashCommand);
  executeSlashRef.current = executeSlashCommand;

  const handlePopupKeyDown = useCallback(
    (event: KeyboardEvent, editor: Editor | null): boolean => {
      const active = refs.current.mentionPopupOpen
        ? {
            items: refs.current.filteredCandidates,
            close: () => setMentionTrigger(CLOSED_TRIGGER),
            pick: (c: MentionCandidate) => editor && insertCandidate(editor, c),
          }
        : fileTriggerRef.current.open
          ? {
              items: refs.current.filteredFiles,
              close: () => setFileTrigger(CLOSED_TRIGGER),
              pick: (f: WorkspaceFileEntry) => editor && insertFileEntry(editor, f),
            }
          : slashTriggerRef.current.open
            ? {
                items: refs.current.filteredSlash,
                close: () => setSlashTrigger(CLOSED_TRIGGER),
                pick: (s: SlashCommandItem) => {
                  if (editor) void executeSlashRef.current(editor, s);
                },
              }
            : null;
      if (!active) return false;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        if (active.items.length > 0)
          setSelectedIndex((i) => (i + (event.key === 'ArrowDown' ? 1 : -1) + active.items.length) % active.items.length);
        return true;
      }
      if ((event.key === 'Enter' || event.key === 'Tab') && active.items.length > 0 && editor) {
        event.preventDefault();
        const chosen = active.items[selectedIndexRef.current] ?? active.items[0];
        if (chosen) (active.pick as (x: unknown) => void)(chosen);
        return true;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        active.close();
        return true;
      }
      return false;
    },
    [insertCandidate, insertFileEntry],
  );

  const lookupHandle = useCallback(
    (seatId: SeatId): string | null =>
      snapshot?.seats.find((s) => s.id === seatId)?.handle ?? scopedCandidates.find((c) => c.seatId === seatId)?.handle ?? null,
    [snapshot, scopedCandidates],
  );

  const insertManualTrigger = useCallback(
    (editor: Editor | null, kind: 'mention' | 'file' | 'slash', draftText: string) => {
      if (!editor || switchingTask) return;
      if (kind === 'mention') {
        const { $from } = editor.state.selection;
        const before = $from.parent.textBetween(0, $from.parentOffset, undefined, '\uFFFC');
        editor
          .chain()
          .focus()
          .insertContent(/[A-Za-z0-9._%+-]$/.test(before) ? ' @' : '@')
          .run();
      } else if (kind === 'file') {
        editor
          .chain()
          .focus()
          .insertContent(draftText.length > 0 && !/\s$/.test(draftText) ? ' #' : '#')
          .run();
      } else {
        editor.chain().focus().clearContent().insertContent('/').run();
      }
    },
    [switchingTask],
  );

  return {
    mentionPopupOpen,
    fileTrigger,
    slashTrigger,
    selectedIndex,
    setSelectedIndex,
    scopedCandidates,
    hasMentionCandidates: scopedCandidates.length > 0,
    filteredCandidates,
    filteredFiles,
    filesLoading,
    filteredSlash,
    closeAllTriggers,
    closeMentionTrigger,
    syncTriggersFromSelection,
    insertCandidate,
    insertFileEntry,
    executeSlashCommand,
    handlePopupKeyDown,
    lookupHandle,
    insertManualTrigger,
  };
}
