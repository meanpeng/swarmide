import { useDraftBook } from './drafts';
import { useCallback, useEffect, useMemo, useSyncExternalStore, useState } from 'react';
import type { Editor } from '@tiptap/react';
import type {
  ComposerRoute,
  CreatedTaskSnapshot,
  DraftAttachment,
  DraftMention,
  EngineCapabilities,
  FollowUpMode,
  KernelClient,
  MentionRejection,
  ModelRef,
  PermissionProfile,
  Seat,
  SeatId,
  Task,
  TaskId,
  TaskSnapshot,
} from '@swarmide/shared';
import { useSwarmControllers, type DraftTaskConfig } from '../../store/SwarmContext';
import { isSameModelRef } from '../../store/SwarmStore';
import type { QueuedMessageItem } from '../../store/timelineTypes';
import { computeLocalRoute, describeRoute, extractDraftFromDoc, type TipTapNodeLike } from '../../lib/composerUtils';
import { requestTimelineScrollToBottom } from '../../lib/timelineScrollBus';
import { errorMessage } from '../shared';
import { markInvalidMentionsInEditor, resolveComposerFollowUp, resolveTargetSeatForRoute } from './SeatMentionNode';

export interface UseComposerSendParams {
  client: KernelClient | null;
  editor: Editor | null;
  activeTaskId: TaskId | null;
  task: Task | null;
  snapshot: Pick<TaskSnapshot, 'task' | 'seats'> | null;
  activeSeat: Seat | null;
  effectiveModel: ModelRef;
  pendingSeatModels: Record<string, ModelRef>;
  setSeatModel: (seatId: SeatId, model: ModelRef) => Promise<void>;
  capabilities: EngineCapabilities[];
  focusSeatId: SeatId | null;
  draftConfig: DraftTaskConfig;
  draftText: string;
  draftMentions: DraftMention[];
  attachments: DraftAttachment[];
  lookupHandle: (seatId: SeatId) => string | null;
  createTask: (opts: {
    title?: string;
    projectDir: string | null;
    lead: ModelRef;
    permission: PermissionProfile;
    isolatedWorktree?: boolean;
  }) => Promise<CreatedTaskSnapshot | null>;
  upsertQueuedMessage: (taskId: TaskId, item: QueuedMessageItem) => void;
}

export function useComposerSend({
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
  attachments,
  lookupHandle,
  createTask,
  upsertQueuedMessage,
}: UseComposerSendParams) {
  const ctl = useSwarmControllers();
  const [previewRoute, setPreviewRoute] = useState<ComposerRoute | null>(null);
  const [rejections, setRejections] = useState<MentionRejection[]>([]);
  const book = useDraftBook();
  const { sending, error: sendError } = useSyncExternalStore(book.subscribe, () => book.status(activeTaskId));
  const setSendError = useCallback((error: string | null) => book.updateStatus(activeTaskId, { error }), [book, activeTaskId]);
  const [followUpOverride, setFollowUpOverride] = useState<{ seatId: SeatId; mode: FollowUpMode } | null>(null);

  const localDraftRoute = useMemo(() => computeLocalRoute(draftText, draftMentions, focusSeatId), [draftText, draftMentions, focusSeatId]);
  const targetSeat = useMemo(
    () => resolveTargetSeatForRoute(snapshot, localDraftRoute, activeSeat),
    [snapshot, localDraftRoute, activeSeat],
  );
  const pendingTargetModel = useMemo(() => {
    const staged = targetSeat ? pendingSeatModels[targetSeat.id] : undefined;
    return targetSeat && staged && !isSameModelRef(targetSeat.model, staged) ? staged : null;
  }, [targetSeat, pendingSeatModels]);
  const followUp = resolveComposerFollowUp(targetSeat, effectiveModel, capabilities, followUpOverride);

  useEffect(() => {
    if (!client || !task) {
      setPreviewRoute(null);
      setRejections([]);
      return;
    }
    if (!draftText.trim() && !draftMentions.length) {
      setPreviewRoute(computeLocalRoute('', [], focusSeatId));
      setRejections([]);
      markInvalidMentionsInEditor(editor, new Set());
      return;
    }
    let cancelled = false;
    void ctl.workspace
      .previewRoute({ taskId: task.id, text: draftText, mentions: draftMentions, focusSeatId })
      .then((res) => {
        if (cancelled) return;
        setPreviewRoute(res.route);
        setRejections(res.rejections);
        markInvalidMentionsInEditor(editor, new Set(res.rejections.map((r) => r.seatId)));
      })
      .catch(() => {
        if (!cancelled) setPreviewRoute(computeLocalRoute(draftText, draftMentions, focusSeatId));
      });
    return () => {
      cancelled = true;
    };
  }, [client, ctl, task, draftText, draftMentions, focusSeatId, editor]);

  const handleSend = useCallback(async () => {
    if (!client || !editor || book.status(activeTaskId).sending || (activeTaskId && !task)) return;
    const { text, mentions: draft } = extractDraftFromDoc(editor.getJSON() as TipTapNodeLike);
    if (!text.trim() && !draft.length && !attachments.length) return;

    let sentTaskId = task?.id,
      mentions = draft,
      effectiveSnapshot: Pick<TaskSnapshot, 'task' | 'seats'> | null = snapshot;
    let sent = book.get(activeTaskId);
    if (sentTaskId) requestTimelineScrollToBottom(sentTaskId);
    book.updateStatus(activeTaskId, { sending: true });
    setSendError(null);
    try {
      if (!sentTaskId) {
        const created = await createTask({
          projectDir: draftConfig.projectDir,
          lead: draftConfig.model,
          permission: draftConfig.permission,
          ...(draftConfig.projectDir && draftConfig.isolatedWorktree ? { isolatedWorktree: true } : {}),
        });
        if (!created) return;
        sentTaskId = created.task.id;
        requestTimelineScrollToBottom(sentTaskId);
        effectiveSnapshot = created;

        const inheritedIds = created.inheritedSeatIds ?? {};
        const unchanged = book.get(null) === sent;
        const transferred = book.transfer(sentTaskId, inheritedIds);
        if (unchanged) sent = transferred;
        mentions = draft.map((m) => ({ ...m, seatId: inheritedIds[m.seatId] ?? m.seatId }));
      }

      const draftKey = JSON.stringify({ taskId: sentTaskId, text, mentions, focusSeatId, attPaths: attachments.map((a) => a.path) });
      let clientMessageId = book.pendingIds.get(draftKey);
      if (!clientMessageId) {
        clientMessageId = `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        book.pendingIds.set(draftKey, clientMessageId);
      }

      const outgoingTargetSeat = resolveTargetSeatForRoute(effectiveSnapshot, computeLocalRoute(text, mentions, focusSeatId), activeSeat);
      const pendingModel = outgoingTargetSeat ? pendingSeatModels[outgoingTargetSeat.id] : undefined;
      if (outgoingTargetSeat && pendingModel && !isSameModelRef(outgoingTargetSeat.model, pendingModel)) {
        if (outgoingTargetSeat.runtime === 'running') {
          setSendError('当前回合仍在运行，请等待结束或停止后再用新模型发送（草稿已保留）。');
          return;
        }
        await setSeatModel(outgoingTargetSeat.id, pendingModel);
      }
      const { requestedFollowUpMode } = resolveComposerFollowUp(
        outgoingTargetSeat,
        pendingModel ?? effectiveModel,
        capabilities,
        followUpOverride,
      );

      const res = await ctl.workspace.send({
        taskId: sentTaskId,
        text,
        mentions,
        focusSeatId,
        attachments: attachments.length > 0 ? attachments : undefined,
        followUpMode: requestedFollowUpMode,
        clientMessageId,
      });

      book.pendingIds.delete(draftKey);
      if (res.ok) {
        if (res.delivery === 'queued' && res.queued) upsertQueuedMessage(sentTaskId, res.queued);
        book.clearIfUnchanged(sentTaskId, sent);
        setRejections([]);
        setFollowUpOverride(null);
      } else {
        setRejections(res.rejections);
        setPreviewRoute(null);
        markInvalidMentionsInEditor(editor, new Set(res.rejections.map((r) => r.seatId)));
      }
    } catch (err) {
      const detail = errorMessage(err);
      book.updateStatus(sentTaskId ?? null, {
        error: sentTaskId ? `发送未确认（${detail}），草稿已保留，可重发（自动幂等去重）。` : `创建会话失败（${detail}），草稿已保留。`,
      });
    } finally {
      book.updateStatus(sentTaskId ?? null, { sending: false });
    }
  }, [
    client,
    ctl,
    editor,
    book,
    activeTaskId,
    setSendError,
    attachments,
    task,
    snapshot,
    createTask,
    draftConfig,
    focusSeatId,
    activeSeat,
    effectiveModel,
    pendingSeatModels,
    setSeatModel,
    capabilities,
    followUpOverride,
    upsertQueuedMessage,
  ]);

  const routeInfo = useMemo(() => describeRoute(previewRoute, lookupHandle), [previewRoute, lookupHandle]);
  return {
    rejections,
    sendError,
    sending,
    setFollowUpOverride,
    targetSeat,
    pendingTargetModel,
    routeInfo,
    ...followUp,
    handleSend,
  };
}
