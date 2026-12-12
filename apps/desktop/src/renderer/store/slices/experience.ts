import type { AbsPath, ExperienceListParams, ExperienceListResult, ExperienceUpdatedEvent, KernelClient } from '@swarmide/shared';
import { EMPTY_EXPERIENCE_STATE, matchesActiveWorkspace, normalizeWorkspacePath } from '../experienceHelper';
import { EventRing, errorMsg, type SyncContext } from '../sync/context';

/**
 * Workspace-private experience list. The raw state lives on the context (`ctx.rawExpState`) and is
 * scoped to the active project dir by setState; requests carry an epoch and are dropped when the
 * workspace, client or epoch moved on.
 */
export class ExperienceSlice {
  private canonicalDir: AbsPath | null = null;
  private lastLoadedKey: string | null = null;
  private lastSyncedKey: string | null = null;
  private lastSyncedClient: KernelClient | null = null;
  private lastSyncedBootstrapGen = 0;
  private requestSeq = 0;
  private readonly events = new EventRing<ExperienceUpdatedEvent>(50);

  constructor(private readonly ctx: SyncContext) {}

  matchesActiveDir = (dir: AbsPath): boolean => matchesActiveWorkspace(dir, this.ctx.state.activeProjectDir, this.canonicalDir);

  maybeSyncWorkspace(): void {
    const { ctx } = this;
    const dir = ctx.state.activeProjectDir;
    const normKey = normalizeWorkspacePath(dir);
    const c = ctx.state.client;
    if (normKey === this.lastSyncedKey && c === this.lastSyncedClient && ctx.bootstrapGen === this.lastSyncedBootstrapGen) return;
    this.lastSyncedKey = normKey;
    this.lastSyncedClient = c;
    this.lastSyncedBootstrapGen = ctx.bootstrapGen;

    const resetRaw = () => {
      this.lastLoadedKey = null;
      ctx.rawExpState = EMPTY_EXPERIENCE_STATE;
      ctx.refreshDerived();
    };
    if (!normKey || !dir) {
      this.requestSeq++;
      this.canonicalDir = null;
      resetRaw();
      return;
    }
    const switching = this.lastLoadedKey !== normKey;
    if (switching) {
      this.requestSeq++;
      this.canonicalDir = null;
    }
    if (!c || ctx.bootstrapGen === 0) {
      if (switching) resetRaw();
      return;
    }
    void this.fetchActive(c, dir, undefined, switching);
  }

  /** Kernel `experience/updated`: refetch only when it concerns the active workspace. */
  onUpdated(c: KernelClient, ev: ExperienceUpdatedEvent): void {
    const currentDir = this.ctx.state.activeProjectDir;
    if (!currentDir || !matchesActiveWorkspace(ev.projectDir, currentDir, this.canonicalDir)) return;
    this.events.push(ev);
    void this.fetchActive(c, currentDir, undefined, false);
  }

  async fetchActive(
    c: KernelClient,
    requestProjectDir: AbsPath,
    filterOverrides: Omit<ExperienceListParams, 'projectDir'> | undefined,
    resetBeforeLoad: boolean,
  ): Promise<ExperienceListResult | null> {
    const { ctx } = this;
    const boundKey = normalizeWorkspacePath(ctx.state.activeProjectDir);
    if (!boundKey || !normalizeWorkspacePath(requestProjectDir)) return null;
    const reqSeq = ++this.requestSeq;
    const isStale = () =>
      this.requestSeq !== reqSeq || ctx.state.client !== c || normalizeWorkspacePath(ctx.state.activeProjectDir) !== boundKey;

    ctx.rawExpState =
      resetBeforeLoad || ctx.rawExpState.workspaceKey !== boundKey
        ? { ...EMPTY_EXPERIENCE_STATE, workspaceKey: boundKey, loading: true }
        : { ...ctx.rawExpState, loading: true, error: null };
    ctx.refreshDerived();

    try {
      const res = await c.call('experience/list', { status: 'all', ...filterOverrides, projectDir: requestProjectDir });
      if (isStale()) return null;
      this.canonicalDir = res.projectDir;
      this.lastLoadedKey = boundKey;
      ctx.rawExpState = {
        workspaceKey: boundKey,
        canonicalKey: normalizeWorkspacePath(res.projectDir),
        entries: res.entries,
        mirrorDir: res.mirrorDir,
        seatHandles: res.seatHandles,
        overThreshold: res.overThreshold,
        loading: false,
        error: null,
      };
      ctx.refreshDerived();
      return res;
    } catch (err) {
      if (isStale()) return null;
      ctx.rawExpState = {
        ...(ctx.rawExpState.workspaceKey === boundKey ? ctx.rawExpState : { ...EMPTY_EXPERIENCE_STATE, workspaceKey: boundKey }),
        loading: false,
        error: errorMsg(err),
      };
      ctx.refreshDerived();
      return null;
    }
  }

  /**
   * Runs a mutation and refetches the active list only if no matching `experience/updated` event
   * arrived meanwhile. Must stay `async`: `requireClient` throws synchronously and callers rely on
   * a rejected promise.
   */
  async runMutation<T>(
    fn: (c: KernelClient) => Promise<T>,
    matchesEvent: (ev: ExperienceUpdatedEvent, result: T) => boolean,
    shouldFallback: (result: T) => boolean,
  ): Promise<T> {
    const { ctx } = this;
    const c = ctx.requireClient();
    const beforeSeq = this.events.seq;
    const result = await fn(c);
    if (
      !this.events.hasSince(beforeSeq, (ev) => matchesEvent(ev, result)) &&
      shouldFallback(result) &&
      ctx.state.activeProjectDir &&
      ctx.state.client === c
    ) {
      void this.fetchActive(c, ctx.state.activeProjectDir, undefined, false);
    }
    return result;
  }
}
