import { normalizeWorkspacePath } from '../experienceHelper';
import type { KernelClient, Seat } from '@swarmide/shared';
import type { SyncContext } from '../sync/context';

/** Workspace-level @mention candidates for the draft composer (no active task). */
export class DraftMentionSlice {
  private version = 0;
  private readonly roster = new Map<string, string>();
  private scheduled: string | null = null;

  onSeat(seat: Seat) {
    const dir = this.ctx.currentDraftProjectDir();
    if (!dir || seat.role !== 'member') return;
    const task = this.ctx.state.tasks.find((t) => t.id === seat.taskId);
    if (task && normalizeWorkspacePath(task.projectDir) !== normalizeWorkspacePath(dir)) return;
    const signature = JSON.stringify([
      seat.memberId,
      seat.lifecycle,
      seat.handle,
      seat.model.backend,
      seat.model.modelId,
      seat.model.effort,
    ]);
    if (this.roster.get(seat.id) === signature) return;
    this.roster.set(seat.id, signature);
    if (this.scheduled === dir) return;
    this.scheduled = dir;
    queueMicrotask(() => {
      if (this.scheduled !== dir) return;
      this.scheduled = null;
      const c = this.ctx.state.client;
      if (c && !this.ctx.disposed && this.ctx.currentDraftProjectDir() === dir) this.fetch(c, dir, false);
    });
  }

  reset() {
    this.version++;
    this.scheduled = null;
    this.ctx.workspaceMentions = null;
    this.lastClient = null;
    this.lastProjectDir = null;
    this.roster.clear();
  }
  private lastProjectDir: string | null = null;
  private lastClient: KernelClient | null = null;

  constructor(private readonly ctx: SyncContext) {}

  maybeSync(draftDir: string | null): void {
    const { ctx } = this;
    const client = ctx.state.client;
    if (draftDir === this.lastProjectDir && client === this.lastClient) return;
    this.roster.clear();
    const clientChanged = client !== this.lastClient;
    this.lastProjectDir = draftDir;
    this.lastClient = client;
    if (clientChanged && ctx.workspaceMentions) {
      ctx.workspaceMentions = null;
      ctx.refreshDerived();
    }
    if (client && draftDir) this.fetch(client, draftDir, true);
  }

  private fetch(c: KernelClient, projectDir: string, clearOnError: boolean): void {
    const { ctx } = this;
    const reqVersion = ++this.version;
    void c.call('composer/workspaceMentionCandidates', { projectDir }).then(
      (candidates) => {
        if (ctx.state.client !== c || ctx.currentDraftProjectDir() !== projectDir || this.version !== reqVersion) return;
        ctx.workspaceMentions = { projectDir, candidates };
        ctx.refreshDerived();
      },
      () => {
        if (!clearOnError || ctx.state.client !== c || this.version !== reqVersion) return;
        ctx.workspaceMentions = null;
        ctx.refreshDerived();
      },
    );
  }
}
