import { useCallback, useEffect, useRef, useState } from 'react';
import { EditorContent, useEditor, type Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import Placeholder from '@tiptap/extension-placeholder';
import { ArrowUp, AtSign, Hash, Image as ImageIcon, Paperclip, Plus, Slash, Square } from 'lucide-react';
import type { DraftMention, ModelRef, PermissionProfile } from '@swarmide/shared';
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui';
import { cn } from '@/lib/utils';
import { getActiveSeat, getSeatSession, useSwarmActions } from '../store/SwarmContext';
import { useShallowSwarm } from './useShallowSelector';
import { extractDraftFromDoc, type TipTapNodeLike } from '../lib/composerUtils';
import { formatContextUsage } from '../lib/metricsFormat';
import { AttachmentStrip } from './AttachmentStrip';
import { ModelPicker } from './ModelPicker';
import { SeatAvatar } from '../lib/avatars';
import { SeatMentionNode } from './composer/SeatMentionNode';
import { useComposerAttachments } from './composer/useComposerAttachments';
import { useComposerTriggers } from './composer/useComposerTriggers';
import { useComposerSend } from './composer/useComposerSend';
import { ComposerTriggerPopups } from './composer/ComposerPopups';
import { ComposerContextIndicator } from './composer/ComposerContextIndicator';
import { ComposerPermissionMenu } from './composer/ComposerPermissionMenu';
import { ComposerRouteBar } from './composer/ComposerRouteBar';

export interface ComposerProps {
  initialDoc?: TipTapNodeLike;
}

export function Composer({ initialDoc }: ComposerProps = {}) {
  const {
    setRightPanelOpen,
    updateDraftConfig,
    startDraftTask,
    createTask,
    stageSeatModel,
    setSeatModel,
    interruptSeat,
    compactSeat,
    resetSeatSession,
    upsertQueuedMessage,
    setPrimaryNav,
    setCenterTab,
    pushNotice,
  } = useSwarmActions();
  const {
    client,
    activeTaskId,
    snapshot,
    switchingTask,

    draftMentionCandidates,
    modelLists,
    capabilities,
    pendingSeatModels,
    focusSeatId,
    rightPanelOpen,
    draftConfig,
  } = useShallowSwarm((s) => ({
    client: s.client,
    activeTaskId: s.activeTaskId,
    snapshot: s.snapshot,
    switchingTask: s.switchingTask || Boolean(s.activeTaskId && !s.snapshot),

    draftMentionCandidates: s.draftMentionCandidates,
    modelLists: s.modelLists,
    capabilities: s.capabilities,
    pendingSeatModels: s.pendingSeatModels,
    focusSeatId: s.focusSeatId,
    rightPanelOpen: s.rightPanelOpen,
    draftConfig: s.draftConfig,
  }));

  const task = snapshot?.task ?? null;
  const activeSeat = getActiveSeat(snapshot, focusSeatId);
  const activeSession = getSeatSession(snapshot, activeSeat);
  const stagedModel = activeSeat ? pendingSeatModels[activeSeat.id] : undefined;
  const effectiveModel: ModelRef = stagedModel ?? (activeSeat ? activeSeat.model : draftConfig.model);
  const effectivePermission: PermissionProfile = activeSeat ? activeSeat.permission : draftConfig.permission;
  const effectiveProjectDir = task ? task.projectDir : draftConfig.projectDir;

  const [draftText, setDraftText] = useState('');
  const [draftMentions, setDraftMentions] = useState<DraftMention[]>([]);
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);

  const isComposingRef = useRef(false);
  const draftVersionRef = useRef(0);
  const setSendErrorRef = useRef<(err: string | null) => void>(() => {});
  const clearSendError = useCallback((err: string | null) => setSendErrorRef.current(err), []);

  const att = useComposerAttachments({
    draftVersionRef,
    setSendError: clearSendError,
    setAddMenuOpen,
    effectiveProjectDir,
    activeTaskId,
    pushNotice,
  });

  const handleClearDraft = useCallback(() => {
    setDraftText('');
    setDraftMentions([]);
  }, []);
  const handleClearAllDraft = useCallback(() => {
    setDraftText('');
    setDraftMentions([]);
    att.setAttachments([]);
  }, [att.setAttachments]);

  const triggers = useComposerTriggers({
    client,
    activeTaskId,
    task,
    snapshot,
    activeSeat,
    switchingTask,

    draftMentionCandidates,
    effectiveProjectDir,
    effectiveModel,
    appendAttachments: att.appendAttachments,
    onClearDraft: handleClearDraft,
    startDraftTask,
    setCenterTab,
    compactSeat,
    resetSeatSession,
    pushNotice,
  });

  const lastSerializedKeyRef = useRef('');
  const syncFromEditor = useCallback(
    (ed: Editor, bumpVersion = false) => {
      if (bumpVersion) {
        draftVersionRef.current++;
        setSendErrorRef.current(null);
      }
      const { text, mentions } = extractDraftFromDoc(ed.getJSON() as TipTapNodeLike);
      const key = `${text}\0${JSON.stringify(mentions)}`;
      if (key !== lastSerializedKeyRef.current) {
        lastSerializedKeyRef.current = key;
        setDraftText(text);
        setDraftMentions(mentions);
      }
      if (!isComposingRef.current) triggers.syncTriggersFromSelection(ed);
    },
    [triggers.syncTriggersFromSelection],
  );

  const handleSendRef = useRef<() => Promise<void>>(async () => {});
  const editorRef = useRef<Editor | null>(null);
  const focusedHandle = focusSeatId && activeSeat && activeSeat.id === focusSeatId ? activeSeat.handle : null;
  const placeholderText = focusedHandle
    ? `发给 @${focusedHandle}…（@ 其他成员可改发给他人）`
    : triggers.hasMentionCandidates
      ? '输入消息，@ 成员、# 文件、/ 命令，或直接粘贴截图…'
      : '输入消息发送给主控，# 引用文件、/ 命令，或直接粘贴截图…';
  const placeholderRef = useRef(placeholderText);
  placeholderRef.current = placeholderText;

  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        heading: false,
        blockquote: false,
        codeBlock: false,
        bulletList: false,
        orderedList: false,
        horizontalRule: false,
      }),
      Placeholder.configure({ placeholder: () => placeholderRef.current }),
      SeatMentionNode,
    ],
    content: initialDoc ?? '',
    editorProps: {
      attributes: { 'aria-label': '消息输入框', 'data-testid': 'composer-editor' },
      handleDOMEvents: {
        compositionstart: () => {
          isComposingRef.current = true;
          return false;
        },
        compositionend: () => {
          isComposingRef.current = false;
          setTimeout(() => {
            const ed = editorRef.current;
            if (ed && !ed.isDestroyed) syncFromEditor(ed, true);
          }, 0);
          return false;
        },
      },
      handleKeyDown: (_view, event) => {
        if (event.isComposing || isComposingRef.current || event.keyCode === 229) return false;
        if (triggers.handlePopupKeyDown(event, editorRef.current)) return true;
        if (event.key === 'Enter' && !event.shiftKey) {
          event.preventDefault();
          void handleSendRef.current();
          return true;
        }
        return false;
      },
    },
    onUpdate: ({ editor: ed, transaction }) => {
      if (!transaction.getMeta('swarm:markInvalid')) syncFromEditor(ed, true);
    },
    onSelectionUpdate: ({ editor: ed }) => syncFromEditor(ed, false),
  });
  editorRef.current = editor;

  const sendState = useComposerSend({
    client,
    editor,
    activeTaskId,
    task,
    snapshot,
    activeSeat,
    effectiveModel,
    pendingSeatModels,
    setSeatModel,
    capabilities,
    focusSeatId,
    draftConfig,
    draftText,
    draftMentions,
    attachments: att.attachments,
    draftVersionRef,
    syncFromEditor,
    lookupHandle: triggers.lookupHandle,
    createTask,
    upsertQueuedMessage,
    onClearAllDraft: handleClearAllDraft,
    closeAllTriggers: triggers.closeAllTriggers,
  });
  setSendErrorRef.current = sendState.setSendError;
  handleSendRef.current = sendState.handleSend;

  useEffect(() => {
    if (editor && !editor.isDestroyed) syncFromEditor(editor, false);
  }, [editor, syncFromEditor]);
  useEffect(() => {
    if (editor && !editor.isDestroyed) editor.view.dispatch(editor.state.tr.setMeta('swarm:placeholderRefresh', true));
  }, [editor, triggers.hasMentionCandidates, focusedHandle]);

  const isRunning = sendState.targetIsRunning || activeSeat?.runtime === 'running';
  const hasPayload = draftText.trim().length > 0 || draftMentions.length > 0 || att.attachments.length > 0;
  const showRoutePill =
    sendState.rejections.length > 0 ||
    sendState.sendError !== null ||
    draftMentions.length > 0 ||
    sendState.pendingTargetModel !== null ||
    (sendState.targetIsRunning && hasPayload);
  const contextUsage = activeSession?.context ? formatContextUsage(activeSession.context) : null;

  return (
    <div className="shrink-0 bg-background px-6 pb-4 pt-2">
      <div className="relative mx-auto max-w-[780px]">
        <ComposerTriggerPopups
          editor={editor}
          task={task}
          switchingTask={switchingTask}
          effectiveProjectDir={effectiveProjectDir}
          mentionPopupOpen={triggers.mentionPopupOpen}
          scopedCandidates={triggers.scopedCandidates}
          filteredCandidates={triggers.filteredCandidates}
          fileTrigger={triggers.fileTrigger}
          filesLoading={triggers.filesLoading}
          filteredFiles={triggers.filteredFiles}
          slashTrigger={triggers.slashTrigger}
          filteredSlash={triggers.filteredSlash}
          selectedIndex={triggers.selectedIndex}
          onSelectIndex={triggers.setSelectedIndex}
          onInsertCandidate={triggers.insertCandidate}
          onInsertFileEntry={triggers.insertFileEntry}
          onExecuteSlashCommand={triggers.executeSlashCommand}
          onCloseMention={triggers.closeMentionTrigger}
          onNavigateRoles={setPrimaryNav}
        />

        {showRoutePill && <ComposerRouteBar sendState={sendState} hasPayload={hasPayload} />}

        <div
          onPaste={(e) => void att.handlePaste(e)}
          onDragOver={(e) => {
            e.preventDefault();
            if (!att.dragOver) att.setDragOver(true);
          }}
          onDragLeave={(e) => {
            if (e.currentTarget === e.target) att.setDragOver(false);
          }}
          onDrop={(e) => void att.handleDrop(e)}
          className={cn(
            'relative rounded-2xl border bg-card transition-all',
            att.dragOver
              ? 'border-info ring-2 ring-info-line bg-info-subtle'
              : 'border-border shadow-xs focus-within:border-faint-foreground focus-within:shadow-sm',
          )}
        >
          {att.dragOver && (
            <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center rounded-2xl bg-background/85 text-ui font-medium text-info-subtle-foreground">
              松开即可把图片或文件添加到上下文
            </div>
          )}
          {att.attachments.length > 0 && (
            <AttachmentStrip
              attachments={att.attachments}
              onRemove={att.removeAttachment}
              compact
              className="px-3 pt-2.5 pb-2 border-b border-border"
            />
          )}
          <div className="px-3.5 pt-2.5 pb-1.5 swarm-tiptap-editor">
            <EditorContent editor={editor} />
          </div>

          <div className="flex items-center justify-between gap-2 px-2 pb-2 pt-0.5 select-none">
            <div className="flex items-center gap-1 min-w-0">
              <DropdownMenu open={addMenuOpen} onOpenChange={setAddMenuOpen}>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    data-testid="composer-add-btn"
                    disabled={switchingTask}
                    className="rounded-full text-muted-foreground hover:text-foreground"
                    title="添加内容"
                    aria-label="添加内容"
                  >
                    <Plus className="size-4 stroke-[1.9]" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent data-testid="composer-add-menu" side="top" align="start" sideOffset={8} className="w-52">
                  <DropdownMenuItem onSelect={() => void att.handlePickNativeFiles(true)}>
                    <ImageIcon className="text-muted-foreground" />
                    <span>添加图片</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => void att.handlePickNativeFiles(false)}>
                    <Paperclip className="text-muted-foreground" />
                    <span>添加本地文件</span>
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={() => triggers.insertManualTrigger(editor, 'mention', draftText)}>
                    <AtSign className="text-muted-foreground" />
                    <span>提及成员</span>
                    <DropdownMenuShortcut>@</DropdownMenuShortcut>
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => triggers.insertManualTrigger(editor, 'file', draftText)}>
                    <Hash className="text-info-subtle-foreground" />
                    <span>引用项目文件</span>
                    <DropdownMenuShortcut>#</DropdownMenuShortcut>
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => triggers.insertManualTrigger(editor, 'slash', draftText)}>
                    <Slash className="text-muted-foreground" />
                    <span>斜杠命令</span>
                    <DropdownMenuShortcut>/</DropdownMenuShortcut>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>

              {activeSeat && (
                <span
                  data-testid="composer-target"
                  title="不带 @ 的消息发给这位成员"
                  className="flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground"
                >
                  <SeatAvatar
                    handle={activeSeat.handle}
                    size={16}
                    runtime={activeSeat.runtime}
                    mood={activeSeat.runtime === 'idle' && hasPayload ? 'listening' : undefined}
                  />
                  @{activeSeat.handle}
                </span>
              )}
              <ComposerPermissionMenu activeSeat={activeSeat} effectivePermission={effectivePermission} backend={effectiveModel.backend} />

              <ModelPicker
                value={effectiveModel}
                modelLists={modelLists}
                open={modelMenuOpen}
                onOpenChange={setModelMenuOpen}
                onChange={(m) => {
                  if (activeSeat) stageSeatModel(activeSeat.id, m);
                  else updateDraftConfig({ model: m });
                }}
              />
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {' '}
              {contextUsage && !rightPanelOpen && (
                <ComposerContextIndicator contextUsage={contextUsage} onOpenPanel={() => setRightPanelOpen(true)} />
              )}
              {isRunning && activeSeat && (
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  onClick={() => void interruptSeat(activeSeat.id)}
                  className="size-7 rounded-full border-destructive-line bg-destructive-subtle text-destructive-subtle-foreground hover:bg-destructive-subtle"
                  title="停止当前回合"
                  aria-label="停止当前回合"
                >
                  <Square className="size-3 fill-current" />
                </Button>
              )}
              {(!isRunning || hasPayload) && (
                <Button
                  type="button"
                  size="icon-sm"
                  onClick={() => void sendState.handleSend()}
                  disabled={sendState.sending || switchingTask || !hasPayload}
                  data-testid="composer-send-btn"
                  className={cn(
                    'size-7 rounded-full',
                    isRunning ? 'bg-info text-info-foreground hover:bg-info/90' : 'bg-primary text-primary-foreground hover:bg-primary/90',
                  )}
                  title={
                    sendState.targetIsRunning
                      ? sendState.effectiveFollowUpMode === 'steer'
                        ? '立即插话到当前回合 (Enter)'
                        : '加入待发队列，回合结束后发送 (Enter)'
                      : '发送 (Enter)'
                  }
                  aria-label={isRunning ? '插话或排队发送' : '发送消息'}
                >
                  <ArrowUp className="size-4 stroke-[2.2]" />
                </Button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
