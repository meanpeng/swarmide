import { useCallback, useEffect, useRef, useState } from 'react';
import { EditorContent, useEditor, type Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import Placeholder from '@tiptap/extension-placeholder';
import {
  AlertCircle, ArrowUp, AtSign, Check, ChevronDown, Eye, Hand, Hash,
  Image as ImageIcon, Paperclip, PencilLine, Plus, ShieldAlert, ShieldCheck, Slash, Square, type LucideIcon,
} from 'lucide-react';
import type { DraftMention, ModelRef, PermissionProfile } from '@swarmide/shared';
import {
  Badge, Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuShortcut,
  DropdownMenuTrigger, Tooltip, TooltipContent, TooltipTrigger,
} from '@/components/ui';
import { cn } from '@/lib/utils';
import { getActiveSeat, getSeatSession, useSwarmActions } from '../store/SwarmContext';
import { useShallowSwarm } from './useShallowSelector';
import { extractDraftFromDoc, type TipTapNodeLike } from '../lib/composerUtils';
import { formatModelShortName, formatPermissionLabel } from '../lib/avatars';
import { formatContextUsage } from '../lib/metricsFormat';
import { AttachmentStrip } from './AttachmentStrip';
import { ModelPicker } from './ModelPicker';
import { SeatAvatar } from '../lib/avatars';
import { SeatMentionNode } from './composer/SeatMentionNode';
import { useComposerAttachments } from './composer/useComposerAttachments';
import { useComposerTriggers } from './composer/useComposerTriggers';
import { useComposerSend } from './composer/useComposerSend';
import { ComposerTriggerPopups } from './composer/ComposerPopups';
import { formatMentionRejections } from './shared';

export interface ComposerProps { initialDoc?: TipTapNodeLike; }

const PERMISSION_OPTIONS: { value: PermissionProfile; label: string; desc: string; agyNote?: string; icon: LucideIcon }[] = [
  { value: 'read_only', label: '只读模式', desc: '只读取和检索，不改文件', icon: Eye },
  { value: 'ask', label: '每次确认', desc: '改文件、跑命令前都先问你', icon: Hand },
  { value: 'auto_edit', label: '自动编辑', desc: '工作区内的改动和沙箱命令自动放行，其余先问你', icon: PencilLine },
  { value: 'full_access', label: '完全放行', desc: '不再询问，直接执行（高风险，开启时需再确认一次）', agyNote: 'Antigravity 仍可能对个别操作要求确认', icon: ShieldAlert },
];

function ContextRing({ percent }: { percent: number }) {
  const clamped = Math.max(0, Math.min(100, percent));
  const c = 2 * Math.PI * 5.5;
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" className="-rotate-90">
      <circle cx="7" cy="7" r={5.5} fill="none" stroke="currentColor" strokeWidth="1.75" className="text-border" />
      <circle cx="7" cy="7" r={5.5} fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeDasharray={`${(clamped / 100) * c} ${c}`} className={clamped >= 85 ? 'text-destructive' : clamped >= 70 ? 'text-warning' : 'text-muted-foreground'} />
    </svg>
  );
}

export function Composer({ initialDoc }: ComposerProps = {}) {
  const {
    setRightPanelOpen, updateDraftConfig, startDraftTask, createTask, stageSeatModel, setSeatModel, setSeatPermission,
    interruptSeat, compactSeat, resetSeatSession, upsertQueuedMessage, setPrimaryNav, setCenterTab, pushNotice,
  } = useSwarmActions();
  const {
    client, activeTaskId, snapshot, switchingTask, mentionCandidates, draftMentionCandidates,
    modelLists, capabilities, pendingSeatModels, focusSeatId, rightPanelOpen, draftConfig,
  } = useShallowSwarm((s) => ({
    client: s.client, activeTaskId: s.activeTaskId, snapshot: s.snapshot,
    switchingTask: s.switchingTask, mentionCandidates: s.mentionCandidates, draftMentionCandidates: s.draftMentionCandidates,
    modelLists: s.modelLists, capabilities: s.capabilities, pendingSeatModels: s.pendingSeatModels, focusSeatId: s.focusSeatId,
    rightPanelOpen: s.rightPanelOpen, draftConfig: s.draftConfig,
  }));

  const task = snapshot?.task ?? null;
  const activeSeat = getActiveSeat(snapshot, focusSeatId);
  const editingLeadPermission = !activeSeat || activeSeat.role === 'lead';
  const activeSession = getSeatSession(snapshot, activeSeat);
  const stagedModel = activeSeat ? pendingSeatModels[activeSeat.id] : undefined;
  const effectiveModel: ModelRef = stagedModel ?? (activeSeat ? activeSeat.model : draftConfig.model);
  const effectivePermission: PermissionProfile = activeSeat ? activeSeat.permission : draftConfig.permission;
  const effectiveProjectDir = task ? task.projectDir : draftConfig.projectDir;

  const [draftText, setDraftText] = useState('');
  const [draftMentions, setDraftMentions] = useState<DraftMention[]>([]);
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [permMenuOpen, setPermMenuOpen] = useState(false);
  const [confirmFullAccess, setConfirmFullAccess] = useState(false);

  const isComposingRef = useRef(false);
  const draftVersionRef = useRef(0);
  const setSendErrorRef = useRef<(err: string | null) => void>(() => {});
  const clearSendError = useCallback((err: string | null) => setSendErrorRef.current(err), []);

  const att = useComposerAttachments({
    draftVersionRef, setSendError: clearSendError, setAddMenuOpen, effectiveProjectDir, activeTaskId, pushNotice,
  });

  const handleClearDraft = useCallback(() => { setDraftText(''); setDraftMentions([]); }, []);
  const handleClearAllDraft = useCallback(() => { setDraftText(''); setDraftMentions([]); att.setAttachments([]); }, [att.setAttachments]);

  const triggers = useComposerTriggers({
    client, activeTaskId, task, snapshot, activeSeat, switchingTask, mentionCandidates, draftMentionCandidates,
    effectiveProjectDir, effectiveModel, appendAttachments: att.appendAttachments, onClearDraft: handleClearDraft,
    startDraftTask, setCenterTab, compactSeat, resetSeatSession, pushNotice,
  });

  const lastSerializedKeyRef = useRef('');
  const syncFromEditor = useCallback((ed: Editor, bumpVersion = false) => {
    if (bumpVersion) { draftVersionRef.current++; setSendErrorRef.current(null); }
    const { text, mentions } = extractDraftFromDoc(ed.getJSON() as TipTapNodeLike);
    const key = `${text}\0${JSON.stringify(mentions)}`;
    if (key !== lastSerializedKeyRef.current) { lastSerializedKeyRef.current = key; setDraftText(text); setDraftMentions(mentions); }
    if (!isComposingRef.current) triggers.syncTriggersFromSelection(ed);
  }, [triggers.syncTriggersFromSelection]);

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
      StarterKit.configure({ heading: false, blockquote: false, codeBlock: false, bulletList: false, orderedList: false, horizontalRule: false }),
      Placeholder.configure({ placeholder: () => placeholderRef.current }),
      SeatMentionNode,
    ],
    content: initialDoc ?? '',
    editorProps: {
      attributes: { 'aria-label': '消息输入框', 'data-testid': 'composer-editor' },
      handleDOMEvents: {
        compositionstart: () => { isComposingRef.current = true; return false; },
        compositionend: () => {
          isComposingRef.current = false;
          setTimeout(() => { const ed = editorRef.current; if (ed && !ed.isDestroyed) syncFromEditor(ed, true); }, 0);
          return false;
        },
      },
      handleKeyDown: (_view, event) => {
        if (event.isComposing || isComposingRef.current || event.keyCode === 229) return false;
        if (triggers.handlePopupKeyDown(event, editorRef.current)) return true;
        if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void handleSendRef.current(); return true; }
        return false;
      },
    },
    onUpdate: ({ editor: ed, transaction }) => { if (!transaction.getMeta('swarm:markInvalid')) syncFromEditor(ed, true); },
    onSelectionUpdate: ({ editor: ed }) => syncFromEditor(ed, false),
  });
  editorRef.current = editor;

  const sendState = useComposerSend({
    client, editor, activeTaskId, task, snapshot, activeSeat, effectiveModel, pendingSeatModels, setSeatModel, capabilities, focusSeatId,
    draftConfig, draftText, draftMentions, attachments: att.attachments, draftVersionRef, syncFromEditor,
    lookupHandle: triggers.lookupHandle, createTask, upsertQueuedMessage,
    onClearAllDraft: handleClearAllDraft, closeAllTriggers: triggers.closeAllTriggers,
  });
  setSendErrorRef.current = sendState.setSendError;
  handleSendRef.current = sendState.handleSend;

  useEffect(() => { if (editor && !editor.isDestroyed) syncFromEditor(editor, false); }, [editor, syncFromEditor]);
  useEffect(() => {
    if (editor && !editor.isDestroyed) editor.view.dispatch(editor.state.tr.setMeta('swarm:placeholderRefresh', true));
  }, [editor, triggers.hasMentionCandidates, focusedHandle]);

  const isRunning = sendState.targetIsRunning || activeSeat?.runtime === 'running';
  const hasPayload = draftText.trim().length > 0 || draftMentions.length > 0 || att.attachments.length > 0;
  const showRoutePill = sendState.rejections.length > 0 || sendState.sendError !== null || draftMentions.length > 0 || sendState.pendingTargetModel !== null || (sendState.targetIsRunning && hasPayload);
  const contextUsage = activeSession?.context ? formatContextUsage(activeSession.context) : null;
  const activePermOpt = PERMISSION_OPTIONS.find((o) => o.value === effectivePermission);
  const ActivePermIcon = activePermOpt?.icon ?? ShieldCheck;
  const leadFullAccess = snapshot?.seats.some((s) => s.id === snapshot.task.leadSeatId && s.permission === 'full_access');
  const leadFullAccessDescription = '可写成员的命令自动放行，任务决策交给主控';
  const permTooltip = editingLeadPermission && effectivePermission === 'full_access' ? leadFullAccessDescription
    : leadFullAccess && activeSeat?.access === 'write' && effectivePermission !== 'read_only' ? '当前随主控完全放行，此处显示成员配置'
      : effectiveModel.backend === 'antigravity' && activePermOpt?.agyNote ? `${activePermOpt.desc}（${activePermOpt.agyNote}）`
        : activePermOpt?.desc ?? formatPermissionLabel(effectivePermission);

  const handlePickPermission = async (profile: PermissionProfile) => {
    setPermMenuOpen(false);
    if (profile === 'full_access') { setConfirmFullAccess(true); return; }
    if (activeSeat) await setSeatPermission(activeSeat.id, profile);
    else updateDraftConfig({ permission: profile });
  };

  return (
    <div className="shrink-0 bg-background px-6 pb-4 pt-2">
      <div className="relative mx-auto max-w-[780px]">
        <ComposerTriggerPopups
          editor={editor} task={task} switchingTask={switchingTask} effectiveProjectDir={effectiveProjectDir}
          mentionPopupOpen={triggers.mentionPopupOpen} scopedCandidates={triggers.scopedCandidates}
          filteredCandidates={triggers.filteredCandidates} fileTrigger={triggers.fileTrigger}
          filesLoading={triggers.filesLoading} filteredFiles={triggers.filteredFiles}
          slashTrigger={triggers.slashTrigger} filteredSlash={triggers.filteredSlash}
          selectedIndex={triggers.selectedIndex} onSelectIndex={triggers.setSelectedIndex}
          onInsertCandidate={triggers.insertCandidate} onInsertFileEntry={triggers.insertFileEntry}
          onExecuteSlashCommand={triggers.executeSlashCommand} onCloseMention={triggers.closeMentionTrigger}
          onNavigateRoles={setPrimaryNav}
        />

        {showRoutePill && (
          <div className="mb-2 flex flex-wrap items-center gap-2 px-1">
            {sendState.rejections.length > 0 ? (
              <Badge data-testid="route-badge" variant="destructive" className="gap-1.5 px-2.5 py-0.5 text-xs">
                <AlertCircle className="size-3.5" />
                <span>草稿已保留：{formatMentionRejections(sendState.rejections)}</span>
              </Badge>
            ) : sendState.routeInfo.kind === 'direct' ? (
              <Badge data-testid="route-badge" variant="default" className="bg-info text-info-foreground px-2.5 py-0.5 text-xs">{sendState.routeInfo.label}</Badge>
            ) : sendState.routeInfo.kind === 'lead_orchestrate' ? (
              <Badge data-testid="route-badge" variant="info" className="px-2.5 py-0.5 text-xs">{sendState.routeInfo.label}</Badge>
            ) : null}

            {sendState.pendingTargetModel && sendState.rejections.length === 0 && (
              <Badge data-testid="pending-model-badge" variant="secondary" className="gap-1.5 px-2.5 py-0.5 text-xs">
                <span>
                  待切模型：{formatModelShortName(sendState.pendingTargetModel.modelId)}
                  {sendState.targetIsRunning ? ' · 当前回合结束后可发送' : ' · 发送新消息时生效'}
                </span>
              </Badge>
            )}

            {sendState.targetIsRunning && hasPayload && sendState.rejections.length === 0 && !sendState.pendingTargetModel && (
              <div className="inline-flex items-center gap-1.5">
                <Badge data-testid="steer-mode-badge" variant="info" className="gap-1.5 px-2.5 py-0.5 text-xs">
                  <span className="h-1.5 w-1.5 rounded-full bg-info animate-pulse" />
                  <span>
                    {sendState.effectiveFollowUpMode === 'steer'
                      ? '运行中 · 发送将直接插话注入当前回合'
                      : sendState.supportsNativeSteer ? '运行中 · 已选排队，将在当前回合结束后发送' : '运行中 · 发送将自动排队到下一轮'}
                  </span>
                </Badge>
                {sendState.supportsNativeSteer && sendState.targetSeat && (
                  <Button type="button" variant="outline" size="sm" data-testid="followup-mode-toggle" onClick={() => sendState.setFollowUpOverride({ seatId: sendState.targetSeat!.id, mode: sendState.effectiveFollowUpMode === 'steer' ? 'queue' : 'steer' })} className="h-6 rounded-full px-2 text-2xs">
                    {sendState.effectiveFollowUpMode === 'steer' ? '改为排队' : '改为插话'}
                  </Button>
                )}
              </div>
            )}

            {sendState.sendError && (
              <Badge data-testid="send-error-banner" variant="warning" className="gap-1.5 px-2.5 py-0.5 text-xs">
                <AlertCircle className="size-3.5 shrink-0" /><span>{sendState.sendError}</span>
              </Badge>
            )}
          </div>
        )}

        <div
          onPaste={(e) => void att.handlePaste(e)}
          onDragOver={(e) => { e.preventDefault(); if (!att.dragOver) att.setDragOver(true); }}
          onDragLeave={(e) => { if (e.currentTarget === e.target) att.setDragOver(false); }}
          onDrop={(e) => void att.handleDrop(e)}
          className={cn('relative rounded-2xl border bg-card transition-all', att.dragOver ? 'border-info ring-2 ring-info-line bg-info-subtle' : 'border-border shadow-xs focus-within:border-faint-foreground focus-within:shadow-sm')}
        >
          {att.dragOver && (
            <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center rounded-2xl bg-background/85 text-ui font-medium text-info-subtle-foreground">
              松开即可把图片或文件添加到上下文
            </div>
          )}
          {att.attachments.length > 0 && <AttachmentStrip attachments={att.attachments} onRemove={att.removeAttachment} compact className="px-3 pt-2.5 pb-2 border-b border-border" />}
          <div className="px-3.5 pt-2.5 pb-1.5 swarm-tiptap-editor"><EditorContent editor={editor} /></div>

          <div className="flex items-center justify-between gap-2 px-2 pb-2 pt-0.5 select-none">
            <div className="flex items-center gap-1 min-w-0">
              <DropdownMenu open={addMenuOpen} onOpenChange={setAddMenuOpen}>
                <DropdownMenuTrigger asChild>
                  <Button type="button" variant="ghost" size="icon-sm" data-testid="composer-add-btn" disabled={switchingTask} className="rounded-full text-muted-foreground hover:text-foreground" title="添加内容" aria-label="添加内容">
                    <Plus className="size-4 stroke-[1.9]" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent data-testid="composer-add-menu" side="top" align="start" sideOffset={8} className="w-52">
                  <DropdownMenuItem onSelect={() => void att.handlePickNativeFiles(true)}><ImageIcon className="text-muted-foreground" /><span>添加图片</span></DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => void att.handlePickNativeFiles(false)}><Paperclip className="text-muted-foreground" /><span>添加本地文件</span></DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={() => triggers.insertManualTrigger(editor, 'mention', draftText)}><AtSign className="text-muted-foreground" /><span>提及成员</span><DropdownMenuShortcut>@</DropdownMenuShortcut></DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => triggers.insertManualTrigger(editor, 'file', draftText)}><Hash className="text-info-subtle-foreground" /><span>引用项目文件</span><DropdownMenuShortcut>#</DropdownMenuShortcut></DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => triggers.insertManualTrigger(editor, 'slash', draftText)}><Slash className="text-muted-foreground" /><span>斜杠命令</span><DropdownMenuShortcut>/</DropdownMenuShortcut></DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>

              {activeSeat && (
                <span data-testid="composer-target" title="不带 @ 的消息发给这位成员" className="flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground">
                  <SeatAvatar handle={activeSeat.handle} size={16} runtime={activeSeat.runtime} mood={activeSeat.runtime === 'idle' && hasPayload ? 'listening' : undefined} />@{activeSeat.handle}
                </span>
              )}

              <DropdownMenu open={permMenuOpen} onOpenChange={setPermMenuOpen}>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <DropdownMenuTrigger asChild>
                      <Button type="button" variant="ghost" size="sm" className="h-7 gap-1 rounded-md px-2 text-xs text-muted-foreground hover:text-foreground">
                        <ActivePermIcon className={cn('size-3.5', effectivePermission === 'full_access' ? 'text-destructive-subtle-foreground' : 'text-muted-foreground')} />
                        <span>{formatPermissionLabel(effectivePermission)}</span>
                        <ChevronDown className="size-3 text-muted-foreground" />
                      </Button>
                    </DropdownMenuTrigger>
                  </TooltipTrigger>
                  <TooltipContent>{permTooltip}</TooltipContent>
                </Tooltip>
                <DropdownMenuContent side="top" align="start" sideOffset={8} className="w-[320px] p-1.5">
                  {PERMISSION_OPTIONS.map((opt) => {
                    const selected = effectivePermission === opt.value;
                    return (
                      <DropdownMenuItem key={opt.value} onSelect={() => void handlePickPermission(opt.value)} className={cn('flex-col items-start gap-0.5 rounded-md px-2.5 py-2', selected && 'bg-accent')}>
                        <div className="flex w-full items-center justify-between text-xs font-medium text-foreground">
                          <span className="flex items-center gap-2">
                            <opt.icon className={cn('size-3.5', opt.value === 'full_access' ? 'text-destructive-subtle-foreground' : 'text-muted-foreground')} />
                            {opt.label}
                          </span>
                          {selected && <Check className="size-3.5 text-foreground" />}
                        </div>
                        <div className="pl-[22px] text-2xs leading-snug text-muted-foreground">
                          {opt.value === 'full_access' && editingLeadPermission ? leadFullAccessDescription : opt.desc}
                          {effectiveModel.backend === 'antigravity' && opt.agyNote && !(opt.value === 'full_access' && editingLeadPermission) ? ` · ${opt.agyNote}` : ''}
                        </div>
                      </DropdownMenuItem>
                    );
                  })}
                </DropdownMenuContent>
              </DropdownMenu>

              <ModelPicker value={effectiveModel} modelLists={modelLists} open={modelMenuOpen} onOpenChange={setModelMenuOpen} onChange={(m) => { if (activeSeat) stageSeatModel(activeSeat.id, m); else updateDraftConfig({ model: m }); }} />
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {contextUsage && !rightPanelOpen && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button type="button" variant="ghost" size="sm" data-testid="composer-context-indicator" aria-label={`上下文 ${contextUsage.headline}`} onClick={() => setRightPanelOpen(true)} className="h-7 gap-1.5 rounded-md px-1.5 text-2xs font-medium text-muted-foreground tabular-nums hover:text-foreground">
                      {contextUsage.percent !== null ? <ContextRing percent={contextUsage.percent} /> : contextUsage.headline}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>上下文 {contextUsage.headline}{contextUsage.detail ? ` (${contextUsage.detail})` : ''} · 点击展开右栏</TooltipContent>
                </Tooltip>
              )}
              {isRunning && activeSeat && (
                <Button type="button" variant="outline" size="icon-sm" onClick={() => void interruptSeat(activeSeat.id)} className="size-7 rounded-full border-destructive-line bg-destructive-subtle text-destructive-subtle-foreground hover:bg-destructive-subtle" title="停止当前回合" aria-label="停止当前回合">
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
                  className={cn('size-7 rounded-full', isRunning ? 'bg-info text-info-foreground hover:bg-info/90' : 'bg-primary text-primary-foreground hover:bg-primary/90')}
                  title={sendState.targetIsRunning ? (sendState.effectiveFollowUpMode === 'steer' ? '立即插话到当前回合 (Enter)' : '加入待发队列，回合结束后发送 (Enter)') : '发送 (Enter)'}
                  aria-label={isRunning ? '插话或排队发送' : '发送消息'}
                >
                  <ArrowUp className="size-4 stroke-[2.2]" />
                </Button>
              )}
            </div>
          </div>
        </div>
      </div>

      <Dialog open={confirmFullAccess} onOpenChange={setConfirmFullAccess}>
        <DialogContent className="sm:max-w-[400px]">
          <DialogHeader>
            <div className="flex items-center gap-2 text-destructive-subtle-foreground">
              <ShieldAlert className="size-4 shrink-0" /><DialogTitle>确认开启「完全放行」？</DialogTitle>
            </div>
            <DialogDescription className="text-ui">
              {editingLeadPermission
                ? '开启后，主控和可写成员会自动执行命令，包含可能修改工作区外文件、删除数据或访问网络的操作。招聘、成员提问和审查升级由主控处理。'
                : <>开启后当前成员会自动执行常规文件编辑与命令。高危操作（如 <code className="font-mono text-xs">git push</code>）仍需确认。</>}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setConfirmFullAccess(false)}>取消</Button>
            <Button variant="destructive" size="sm" onClick={() => { setConfirmFullAccess(false); if (activeSeat) void setSeatPermission(activeSeat.id, 'full_access', true); else updateDraftConfig({ permission: 'full_access' }); }}>
              确认风险并开启
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
