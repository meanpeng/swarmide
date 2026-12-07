import type { KernelClient } from '@swarmide/shared';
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
import { TalentSlice } from './slices/talent';
import { TaskListSlice } from './slices/taskList';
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

  readonly actions: SwarmActions;
  /** Typed per-feature kernel command wrappers for views (see controllers/index.ts). */
  readonly controllers: SwarmControllers;

  constructor(opts: { injectedClient?: KernelClient; batchMode?: StreamBatchMode } = {}) {
    this.injectedClient = opts.injectedClient;
    const ctx = new SyncContext(opts.injectedClient, opts.batchMode);
    const approvals = new ApprovalSlice(ctx);
    const streams = new StreamSlice(ctx);
    const board = new BoardWindowSlice(ctx);
    const mentions = new DraftMentionSlice(ctx);
    const experience = new ExperienceSlice(ctx);
    const seatPlans = new SeatPlanSlice(ctx);
    this.ctx = ctx;
    this.parts = {
      ctx, approvals, streams, board, mentions, experience, seatPlans,
      taskList: new TaskListSlice(ctx, approvals),
      notices: new NoticeSlice(ctx),
      activeTask: new ActiveTaskSlice(ctx, approvals, board, streams, seatPlans),
      talent: new TalentSlice(ctx),
      connect: () => this.connect(),
      actions: () => this.actions,
    };
    ctx.onCommitEffects = (draftDir) => {
      mentions.maybeSync(draftDir);
      experience.maybeSyncWorkspace();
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
    const desktopApi = typeof window !== 'undefined' ? window.swarmDesktop : undefined;
    if (desktopApi && !this.injectedClient) {
      this.unsubDesktopStatus = desktopApi.onKernelStatus((info) => {
        if (!info.kernelReady || info.kernelError) {
          ctx.connectionGen++;
          this.teardownClient();
          ctx.setState({ runtimeInfo: info, client: null, loading: false, connectionError: info.kernelError ?? 'Tutti 内核连接已断开，请点击重试连接。' });
        } else {
          ctx.setState({ runtimeInfo: info });
        }
      });
    }
    void this.connect();
  }

  dispose(): void {
    const { ctx } = this;
    ctx.disposed = true;
    ctx.connectionGen++;
    this.parts.streams.dispose();
    this.unsubDesktopStatus?.();
    this.unsubDesktopStatus = null;
    this.teardownClient();
    this.parts.notices.dispose();
  }

  private teardownClient(): void {
    this.parts.activeTask.teardown();
    this.parts.seatPlans.teardown();
    this.parts.taskList.teardown();
    this.unsubClientEvents?.();
    this.unsubClientEvents = null;
    this.ownedDispose?.();
    this.ownedDispose = null;
    this.parts.talent.teardown();
  }

  private async connect(): Promise<void> {
    const { ctx, parts } = this;
    const gen = ++ctx.connectionGen;
    this.teardownClient();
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
        void parts.activeTask.refreshActive();
        parts.taskList.queue();
        void this.actions.refreshExperiences();
        if (ctx.state.client) void parts.talent.triggerRefresh(ctx.state.client);
      },
    });
    if (ctx.connectionGen !== gen) { resolved.dispose?.(); return; }
    this.ownedDispose = resolved.dispose;
    if (!resolved.client || resolved.error) {
      ctx.setState({ runtimeInfo: resolved.runtimeInfo, client: null, connectionError: resolved.error ?? '未能连接 Tutti 内核', loading: false });
      return;
    }
    await bindAndBootstrap(resolved.client, { runtimeInfo: resolved.runtimeInfo });
  }
}
