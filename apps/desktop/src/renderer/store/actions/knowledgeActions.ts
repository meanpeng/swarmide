import type { ExperienceEntry, ExperienceUpdatedEvent, KernelClient } from '@swarmide/shared';
import { normalizeWorkspacePath } from '../experienceHelper';
import type { SwarmActions } from '../swarmTypes';
import type { StoreParts } from '../sync/parts';

/**
 * Workspace experience actions. Every Promise-returning action
 * keeps an `async` boundary (directly or via `runMutation`) so precondition throws surface as
 * rejected promises, never synchronous exceptions.
 */
export function createKnowledgeActions(p: StoreParts) {
  const { ctx, experience } = p;

  const expEntryMut = (reasons: ExperienceUpdatedEvent['reason'][], fn: (c: KernelClient) => Promise<ExperienceEntry>) =>
    experience.runMutation(
      fn,
      (ev, e) => reasons.includes(ev.reason) && ev.entryId === e.id,
      (e) => experience.matchesActiveDir(e.projectDir),
    );
  return {
    refreshExperiences: async (params) => {
      const c = ctx.state.client;
      const targetDir = params?.projectDir ?? ctx.state.activeProjectDir;
      if (!c || !targetDir || !normalizeWorkspacePath(targetDir)) return null;
      const { projectDir: explicitDir, ...rest } = params ?? {};
      return explicitDir && !experience.matchesActiveDir(explicitDir)
        ? c.call('experience/list', { status: 'all', ...rest, projectDir: targetDir })
        : experience.fetchActive(c, targetDir, rest, false);
    },
    listExperiences: async (params) => {
      const { projectDir: _ignored, ...rest } = params ?? {};
      return ctx.requireClient().call('experience/list', { status: 'all', ...rest, projectDir: ctx.resolveProjectDir(params?.projectDir) });
    },
    getExperience: async (id) => ctx.requireClient().call('experience/get', { id }),
    createExperience: (params) =>
      expEntryMut(['created'], (c) => c.call('experience/create', { ...params, projectDir: ctx.resolveProjectDir(params.projectDir) })),
    updateExperience: (id, patch) => expEntryMut(['updated'], (c) => c.call('experience/update', { id, patch })),
    setExperiencePinned: (id, pinned) => expEntryMut(['updated'], (c) => c.call('experience/setPinned', { id, pinned })),
    setExperienceStatus: (id, status) =>
      expEntryMut(['expired', 'restored', 'updated'], (c) => c.call('experience/setStatus', { id, status })),
    promoteExperience: (id) => expEntryMut(['promoted'], (c) => c.call('experience/promote', { id })),
    deleteExperience: (id) =>
      experience.runMutation(
        (c) => c.call('experience/delete', { id }),
        (ev) => ev.reason === 'deleted' && ev.entryId === id,
        () => true,
      ),
    undoExperience: (taskId, seq) =>
      experience.runMutation(
        (c) => c.call('experience/undo', { taskId, seq }),
        (ev, r) => ev.reason === 'undo' && ev.entryId === r.entryId,
        (r) => r.undone && r.action !== 'already_undone',
      ),
    cleanupExperiences: (params) =>
      experience.runMutation(
        (c) => c.call('experience/cleanup', { ...params, projectDir: ctx.resolveProjectDir(params?.projectDir) }),
        (ev) => ev.reason === 'cleanup',
        (r) => !r.dryRun && (r.mergedCount > 0 || r.prunedExpiredCount > 0) && experience.matchesActiveDir(r.projectDir),
      ),
    exportExperiences: async (params) =>
      ctx.requireClient().call('experience/export', { ...params, projectDir: ctx.resolveProjectDir(params?.projectDir) }),
  } satisfies Partial<SwarmActions>;
}
