import type { KernelClient } from '@swarmide/shared';
import type { SyncContext } from '../sync/context';

/** Workspace-level @mention candidates for the draft composer (no active task). */
export class DraftMentionSlice {
  private version = 0;
  private lastProjectDir: string | null = null;
  private lastClient: KernelClient | null = null;

  constructor(private readonly ctx: SyncContext) {}

  maybeSync(draftDir: string | null): void {
    const { ctx } = this;
    const client = ctx.state.client;
    if (draftDir === this.lastProjectDir && client === this.lastClient) return;
    const clientChanged = client !== this.lastClient;
    this.lastProjectDir = draftDir;
    this.lastClient = client;
    if (clientChanged && ctx.workspaceMentions) { ctx.workspaceMentions = null; ctx.refreshDerived(); }
    if (client && draftDir) this.fetch(client, draftDir, true);
  }

  fetch(c: KernelClient, projectDir: string, clearOnError: boolean): void {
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
