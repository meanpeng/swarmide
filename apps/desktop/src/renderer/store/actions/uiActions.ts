import type { KernelClient, TaskId } from '@swarmide/shared';
import type { SwarmActions } from '../swarmTypes';
import { DRAFT_PANEL_KEY, EMPTY_ACTIVE_TASK_PATCH, SKIP, errorMsg } from '../sync/context';
import type { StoreParts } from '../sync/parts';
import {
  loadIsolatedWorktreePref,
  removeQueuedMessageFromMap,
  saveDraftConfig,
  saveIsolatedWorktreePref,
  saveTimelineActivityModes,
  upsertQueuedMessageInMap,
  type DraftTaskConfig,
} from '../taskState';

/** Navigation, panels, draft config, queued messages, notices and board jump/highlight actions. */
export function createUiActions(p: StoreParts) {
  const { ctx, notices, board } = p;
  let fileOpenNonce = 0;
  let previewNonce = 0;
  let jumpSeq = 0;
  let highlightOwnerJump = 0;

  const runQueueCall = async <T>(taskId: TaskId, errPrefix: string, fallback: T, fn: (c: KernelClient) => Promise<T>): Promise<T> => {
    if (!ctx.state.client) return fallback;
    try {
      return await fn(ctx.state.client);
    } catch (err) {
      notices.push('error', `${errPrefix}：${errorMsg(err)}`, taskId);
      return fallback;
    }
  };
  const upsertQueuedMessage: SwarmActions['upsertQueuedMessage'] = (taskId, item) =>
    ctx.setState({ queuedMessagesByTask: upsertQueuedMessageInMap(ctx.state.queuedMessagesByTask, taskId, item) }, SKIP);

  return {
    setPrimaryNav: (primaryNav) => ctx.setState({ primaryNav }),
    setCenterTab: (centerTab) => ctx.setState({ centerTab }),
    setTimelineActivityMode: (mode, targetTaskId) => {
      const tid = targetTaskId ?? ctx.state.activeTaskId;
      if (!tid || ctx.state.timelineActivityModeByTask[tid] === mode) return;
      const next = { ...ctx.state.timelineActivityModeByTask, [tid]: mode };
      saveTimelineActivityModes(next);
      ctx.setState({ timelineActivityModeByTask: next }, SKIP);
    },
    setRightPanelOpen: (next) => {
      if (ctx.state.centerTab === 'chat') ctx.manualRightPanelByTask.set(ctx.state.activeTaskId ?? DRAFT_PANEL_KEY, next);
      ctx.setState({ rightPanelOpen: next }, SKIP);
    },
    setSearchOpen: (searchOpen) => ctx.setState(searchOpen ? { searchOpen, paletteOpen: false } : { searchOpen }, SKIP),
    setPaletteOpen: (paletteOpen) => ctx.setState(paletteOpen ? { paletteOpen, searchOpen: false } : { paletteOpen }, SKIP),
    requestOpenFile: (req) =>
      ctx.setState({
        primaryNav: 'task',
        centerTab: 'files',
        searchOpen: false,
        paletteOpen: false,
        fileOpenRequest: { ...req, nonce: ++fileOpenNonce },
      }),
    clearFileOpenRequest: () => ctx.setState({ fileOpenRequest: null }, SKIP),
    requestPreview: (url) =>
      ctx.setState({
        primaryNav: 'task',
        centerTab: 'preview',
        searchOpen: false,
        paletteOpen: false,
        previewRequest: { url, nonce: ++previewNonce },
      }),
    clearPreviewRequest: () => ctx.setState({ previewRequest: null }, SKIP),
    updateDraftConfig: (patch, opts) => {
      const prev = ctx.state.draftConfig;
      const nextProjectDir = 'projectDir' in patch ? (patch.projectDir ?? null) : prev.projectDir;
      const projectChanged = nextProjectDir !== prev.projectDir;
      const isolatedWorktree = !nextProjectDir
        ? false
        : 'isolatedWorktree' in patch
          ? Boolean(patch.isolatedWorktree)
          : projectChanged
            ? loadIsolatedWorktreePref(nextProjectDir)
            : Boolean(prev.isolatedWorktree);
      const next: DraftTaskConfig = {
        ...prev,
        ...patch,
        projectDir: nextProjectDir,
        model: patch.model ? { ...patch.model } : prev.model,
        isolatedWorktree,
      };
      saveDraftConfig(next);
      if ('isolatedWorktree' in patch && nextProjectDir && opts?.rememberIsolated !== false) {
        saveIsolatedWorktreePref(nextProjectDir, isolatedWorktree);
      }
      ctx.setState({ draftConfig: next });
    },
    startDraftTask: (presetProjectDir) => {
      const { state } = ctx;
      let draftConfig = state.draftConfig;
      const dir =
        presetProjectDir !== undefined
          ? presetProjectDir
          : state.snapshot?.task.id === state.activeTaskId
            ? state.snapshot.task.projectDir
            : undefined;
      if (dir !== undefined) {
        draftConfig = { ...draftConfig, projectDir: dir, isolatedWorktree: loadIsolatedWorktreePref(dir) };
        saveDraftConfig(draftConfig);
      }
      ctx.setState({
        ...EMPTY_ACTIVE_TASK_PATCH,
        draftConfig,
        activeTaskId: null,
        switchingTask: false,
        primaryNav: 'task',
        centerTab: 'chat',
      });
    },
    setApprovalTrayOpen: (approvalTrayOpen) => ctx.setState({ approvalTrayOpen }, SKIP),
    upsertQueuedMessage,
    updateQueuedMessage: (taskId, queueId, text, mentions, attachments) =>
      runQueueCall(taskId, '更新排队消息失败', null, async (c) => {
        const res = await c.call('queue/update', { taskId, queueId, text, mentions, attachments });
        if (res.ok) upsertQueuedMessage(taskId, res.item);
        return res;
      }),
    removeQueuedMessage: (taskId, queueId) =>
      runQueueCall(taskId, '删除排队消息失败', false, async (c) => {
        const res = await c.call('queue/remove', { taskId, queueId });
        ctx.setState({ queuedMessagesByTask: removeQueuedMessageFromMap(ctx.state.queuedMessagesByTask, taskId, queueId) }, SKIP);
        return res.removed;
      }),
    sendQueuedMessageNow: (taskId, queueId, strategy) =>
      runQueueCall(taskId, '提前发送失败', null, async (c) => {
        const res = await c.call('queue/sendNow', { taskId, queueId, strategy });
        if (res.outcome === 'dispatched' || res.outcome === 'steered') {
          ctx.setState({ queuedMessagesByTask: removeQueuedMessageFromMap(ctx.state.queuedMessagesByTask, taskId, queueId) }, SKIP);
        } else if (res.outcome === 'interrupting' || res.outcome === 'pending') {
          upsertQueuedMessage(taskId, res.item);
        }
        return res;
      }),
    hydrateQueuedMessages: (taskId, items) => ctx.hydrateQueuedMessages(taskId, items),
    setInspectedTool: (inspectedTool) => ctx.setState({ inspectedTool }, SKIP),
    getSeatHandle: (taskId, seatId) =>
      (ctx.state.snapshot?.task.id === taskId ? ctx.state.snapshot.seats.find((s) => s.id === seatId)?.handle : undefined) ??
      ctx.seatHandle(taskId, seatId) ??
      seatId,
    getTaskTitle: (taskId) =>
      (ctx.state.snapshot?.task.id === taskId ? ctx.state.snapshot.task.title : ctx.state.tasks.find((t) => t.id === taskId)?.title) ??
      taskId,
    dismissNotice: notices.dismiss,
    pauseNoticeDismiss: notices.pause,
    resumeNoticeDismiss: notices.resume,
    pushNotice: notices.push,
    setFocusSeatId: (focusSeatId) => ctx.setState({ focusSeatId }, SKIP),
    setDrawerSeatId: (drawerSeatId) => ctx.setState({ drawerSeatId }, SKIP),
    jumpToSeq: async (taskId, seq, targetTab = 'board') => {
      const jumpId = ++jumpSeq;
      const c = ctx.state.client;
      let nav: number;
      if (ctx.state.activeTaskId !== taskId) {
        const selecting = p.actions().selectTask(taskId);
        nav = ctx.navGen; // selectTask switches the active task synchronously
        await selecting;
        if (ctx.state.snapshot?.task.id !== taskId) return;
      } else {
        ctx.setState({ primaryNav: 'task' });
        nav = ctx.navGen;
      }
      // Any newer jump, ordinary task switch or reconnect invalidates this navigation and its timers.
      const valid = () => jumpId === jumpSeq && nav === ctx.navGen && ctx.state.activeTaskId === taskId && ctx.state.client === c;
      if (!valid()) return;
      ctx.setState({ centerTab: targetTab });
      if (seq === null) return;
      // Targets older than the latest board window must be paged in before highlighting,
      // otherwise the row never renders and the jump silently does nothing.
      const found = c
        ? await board.ensureSeqLoaded(c, taskId, seq, valid).catch(() => false)
        : ctx.state.boardEvents.some((e) => e.seq === seq);
      if (!valid()) return;
      if (!found) {
        notices.push('warn', `未能定位到记录 #${seq}：它可能已被删除，或超出可加载的历史范围`, taskId);
        return;
      }
      highlightOwnerJump = jumpId;
      ctx.setState({ highlightedSeq: seq }, SKIP);
      setTimeout(() => {
        if (valid()) document.getElementById(`board-seq-${seq}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 80);
      setTimeout(() => {
        if (highlightOwnerJump === jumpId && ctx.state.highlightedSeq === seq) ctx.setState({ highlightedSeq: null }, SKIP);
      }, 1800);
    },
    openDelivery: (assignmentId) => {
      if (!ctx.state.activeTaskId) return;
      ctx.setState({
        primaryNav: 'task',
        centerTab: 'diff',
        deliveryFocus: { taskId: ctx.state.activeTaskId, assignmentId, nonce: (ctx.state.deliveryFocus?.nonce ?? 0) + 1 },
      });
    },
    clearDeliveryFocus: () => ctx.setState({ deliveryFocus: null }, SKIP),
    openActionDockGate: (taskId, gateSeq) => {
      if (ctx.state.activeTaskId !== taskId) return;
      ctx.setState({
        primaryNav: 'task',
        centerTab: 'chat',
        actionDockFocus: { taskId, gateSeq, nonce: (ctx.state.actionDockFocus?.nonce ?? 0) + 1 },
      });
    },
    clearActionDockFocus: () => ctx.setState({ actionDockFocus: null }, SKIP),
  } satisfies Partial<SwarmActions>;
}
