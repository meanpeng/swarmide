import type { KernelClient, TaskId } from '@swarmide/shared';
import { createKernelConnection } from '../kernel/clientFactory';
import { createKnowledgeActions } from './actions/knowledgeActions';
import { createTaskActions } from './actions/taskActions';
import { createUiActions } from './actions/uiActions';
import { createControllers, type SwarmControllers } from './controllers';
import { ActiveTaskSlice } from './slices/activeTask';
import { ApprovalSlice } from './slices/approvals';
import { BoardWindowSlice } from './slices/boardWindow';
import { ExperienceSlice } from './slices/experience';
import { DraftMentionSlice } from './slices/mentions';
import { NoticeSlice } from './slices/notices';
import { SeatPlanSlice } from './slices/seatPlans';
import { StreamSlice } from './slices/streams';
import { SystemNotificationSlice } from './slices/systemNotifications';
import { TaskListSlice } from './slices/taskList';
import { TaskSeenSlice } from './slices/taskSeen';
import type { SwarmActions, SwarmContextValue, SwarmState } from './swarmTypes';
import { bindClientSubscriptions } from './sync/bindings';
import { bootstrapClient } from './sync/bootstrap';
import { SyncContext, type StreamBatchMode } from './sync/context';
import type { StoreParts } from './sync/parts';

export { JUMP_MAX_PAGES, TASK_LIST_COALESCE_MS, isSameModelRef, type StreamBatchMode } from './sync/context';

/**
 * Renderer store composer. State and generation guards live in `SyncContext`; domain behaviour
 * lives in `slices/*`, kernel event wiring in `sync/bindings`, handshake in `sync/bootstrap` and
 * public actions in `actions/*`. This class only owns the connection lifecycle and wiring.
 */
export class SwarmStore {
  private readonly ctx: SyncContext;
  private readonly parts: StoreParts;
  private readonly injectedClient?: KernelClient;
  private ownedDispose: (() => void) | null = null;
  private unsubClientEvents: (() => void) | null = null;
  private unsubDesktopStatus: (() => void) | null = null;
  private unsubNotificationClick: (() => void) | null = null;

  readonly actions: SwarmActions;
  /** Typed per-feature kernel command wrappers for views (see controllers/index.ts). */
  readonly controllers: SwarmControllers;

  constructor(opts: { injectedClient?: KernelClient; batchMode?: StreamBatchMode } = {}) {
    this.injectedClient = opts.injectedClient;
    const ctx = new SyncContext(opts.injectedClient, opts.batchMode);
    const systemNotifications = new SystemNotificationSlice(ctx);
    const notices = new NoticeSlice(ctx);
    const approvals = new ApprovalSlice(ctx, notices, systemNotifications);
    const streams = new StreamSlice(ctx);
    const board = new BoardWindowSlice(ctx);
    const mentions = new DraftMentionSlice(ctx);
    const experience = new ExperienceSlice(ctx);
    const seatPlans = new SeatPlanSlice(ctx);
    const taskSeen = new TaskSeenSlice(ctx);
    this.ctx = ctx;
    this.parts = {
      ctx,
      approvals,
      streams,
      board,
      mentions,
      experience,
      seatPlans,
      systemNotifications,
      taskSeen,
      taskList: new TaskListSlice(ctx, approvals, taskSeen),
      notices,
      activeTask: new ActiveTaskSlice(ctx, approvals, board, streams, seatPlans, systemNotifications, notices),
      connect: () => this.connect(),
      actions: () => this.actions,
    };
    ctx.onCommitEffects = (draftDir) => {
      mentions.maybeSync(draftDir);
      experience.maybeSyncWorkspace();
      taskSeen.syncActiveVisible();
    };
    this.actions = {
      ...createUiActions(this.parts),
      ...createTaskActions(this.parts),
      ...createKnowledgeActions(this.parts),
    };
    this.controllers = createControllers(ctx);
  }

  subscribe = (listener: () => void): (() => void) => this.ctx.subscribe(listener);
  getState = (): SwarmState => this.ctx.state;
  getContextValue = (): SwarmContextValue => this.ctx.getContextValue(this.actions);
  flushPendingStreams = (): void => this.parts.streams.flush();

  start(): void {
    const { ctx } = this;
    ctx.disposed = false;
    this.parts.taskSeen.start();
    const desktopApi = typeof window !== 'undefined' ? window.swarmDesktop : undefined;
    if (desktopApi && !this.injectedClient) {
      this.unsubDesktopStatus = desktopApi.onKernelStatus((info) => {
        if (!info.kernelReady || info.kernelError) {
          ctx.connectionGen++;
          this.teardownClient();
          ctx.resetConnection();
          ctx.setState({
            runtimeInfo: info,
            client: null,
            loading: false,
            connectionError: info.kernelError ?? 'Tutti 内核连接已断开，请点击重试连接。',
          });
        } else {
          ctx.setState({ runtimeInfo: info });
        }
      });
    }
    const handleNotificationClick = (target: { taskId?: string; tab?: 'chat' | 'diff' }) => {
      if (ctx.disposed) return;
      if (ctx.state.loading || !ctx.state.client) {
        this.parts.systemNotifications.queueClick(target);
        return;
      }
      this.actions.setPrimaryNav('task');
      if (target.taskId && ctx.state.activeTaskId !== target.taskId) {
        void this.actions.selectTask(target.taskId as TaskId);
      }
      if (target.tab) this.actions.setCenterTab(target.tab);
    };
    if (desktopApi?.onNotificationClick) {
      this.unsubNotificationClick = desktopApi.onNotificationClick(handleNotificationClick);
    }
    if (desktopApi?.consumePendingNotificationClick) {
      void desktopApi
        .consumePendingNotificationClick()
        .then((pending) => {
          if (pending && !ctx.disposed) handleNotificationClick(pending);
        })
        .catch(() => {});
    }
    void this.connect();
  }

  dispose(): void {
    const { ctx } = this;
    ctx.disposed = true;
    ctx.connectionGen++;
    this.unsubDesktopStatus?.();
    this.unsubDesktopStatus = null;
    this.unsubNotificationClick?.();
    this.unsubNotificationClick = null;
    this.teardownClient();
    this.parts.taskSeen.dispose();
    this.parts.notices.dispose();
  }

  private teardownClient(): void {
    this.parts.streams.dispose();
    this.parts.mentions.reset();
    this.parts.activeTask.teardown();
    this.parts.seatPlans.teardown();
    this.parts.taskList.teardown();
    this.parts.systemNotifications.reset();
    this.unsubClientEvents?.();
    this.unsubClientEvents = null;
    this.ownedDispose?.();
    this.ownedDispose = null;
  }

  private async connect(): Promise<void> {
    const { ctx, parts } = this;
    const gen = ++ctx.connectionGen;
    this.teardownClient();
    ctx.resetConnection();
    const bindAndBootstrap = async (client: KernelClient, extra: Partial<SwarmState>) => {
      ctx.setState({ ...extra, client });
      this.unsubClientEvents?.();
      this.unsubClientEvents = bindClientSubscriptions(parts, client, gen);
      await bootstrapClient(parts, client, gen);
    };
    if (this.injectedClient) {
      await bindAndBootstrap(this.injectedClient, { loading: true, connectionError: null });
      return;
    }

    ctx.setState({ loading: true, connectionError: null });
    const resolved = await createKernelConnection({
      onEventGap: () => {
        if (ctx.connectionGen !== gen) return;
        void parts.activeTask.refreshActive();
        parts.taskList.queue();
        void this.actions.refreshExperiences();
      },
    });
    if (ctx.connectionGen !== gen) {
      resolved.dispose?.();
      return;
    }
    this.ownedDispose = resolved.dispose;
    if (!resolved.client || resolved.error) {
      ctx.setState({
        runtimeInfo: resolved.runtimeInfo,
        client: null,
        connectionError: resolved.error ?? '未能连接 Tutti 内核',
        loading: false,
      });
      return;
    }
    await bindAndBootstrap(resolved.client, { runtimeInfo: resolved.runtimeInfo });
  }
}
