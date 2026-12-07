import type { ExperienceEntry, ExperienceUpdatedEvent, KernelClient, TalentUpdatedEvent } from '@swarmide/shared';
import { normalizeWorkspacePath } from '../experienceHelper';
import type { SwarmActions } from '../swarmTypes';
import { SKIP } from '../sync/context';
import type { StoreParts } from '../sync/parts';

/**
 * Field records, talent profiles and workspace experience actions. Every Promise-returning action
 * keeps an `async` boundary (directly or via `runMutation`) so precondition throws surface as
 * rejected promises, never synchronous exceptions.
 */
export function createKnowledgeActions(p: StoreParts) {
  const { ctx, experience, talent, activeTask, notices } = p;

  const expEntryMut = (reasons: ExperienceUpdatedEvent['reason'][], fn: (c: KernelClient) => Promise<ExperienceEntry>) =>
    experience.runMutation(fn, (ev, e) => reasons.includes(ev.reason) && ev.entryId === e.id, (e) => experience.matchesActiveDir(e.projectDir));
  const talentMut = <T,>(
    reason: TalentUpdatedEvent['reason'],
    fn: (c: KernelClient) => Promise<T>,
    keysOf?: (res: T) => (string | null | undefined)[],
    shouldRefresh?: (res: T) => boolean,
  ) => talent.runMutation(
    fn,
    (ev, res) => ev.reason === reason && (!keysOf || keysOf(res).every((k) => !k || ev.profileKeys.includes(k))),
    shouldRefresh,
  );

  return {
    confirmFieldRecord: async (id, summary) => {
      if (!ctx.state.client) return;
      const updated = await ctx.state.client.call('fieldRecord/confirm', { id, edits: { summary } });
      const prev = ctx.state.fieldRecords;
      ctx.setState({ fieldRecords: prev.some((r) => r.id === updated.id) ? prev.map((r) => (r.id === updated.id ? updated : r)) : [updated, ...prev] }, SKIP);
      await activeTask.refreshActive();
      notices.push('info', '实测记录已确认写入人才库', ctx.state.activeTaskId);
    },
    refreshTalentProfiles: () => talent.refreshProfiles(),
    getTalentProfile: async (profileKey) => ctx.requireClient().call('talent/profile', { profileKey }),
    decideFieldRecordBatch: (params) => talentMut('records', (c) => c.call('fieldRecord/decideBatch', params), (r) => r.confirmed.map((x) => x.profileKey), (r) => r.confirmed.length > 0),
    revokeFieldRecords: (params) => talentMut('records', (c) => c.call('fieldRecord/revoke', params), (r) => r.affectedProfiles, (r) => r.revoked.length > 0),
    createUserFieldRecord: (params) => talentMut('records', (c) => c.call('fieldRecord/userCreate', params), (r) => [r.profileKey]),
    decideProfileProposal: (params) => talentMut('claims', (c) => c.call('talent/decideProfileProposal', params), (r) => [r.profileKey], (r) => r.decision === 'approve'),
    rollbackProfileRevision: (profileKey, rev) => talentMut('claims', (c) => c.call('talent/rollbackProfileRevision', { profileKey, rev }), (r) => [r.profileKey]),
    resolveTalentMirrorConflict: (strategy) => talentMut('mirror', (c) => c.call('talent/resolveMirrorConflict', { strategy })),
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
    createExperience: (params) => expEntryMut(['created'], (c) => c.call('experience/create', { ...params, projectDir: ctx.resolveProjectDir(params.projectDir) })),
    updateExperience: (id, patch) => expEntryMut(['updated'], (c) => c.call('experience/update', { id, patch })),
    setExperiencePinned: (id, pinned) => expEntryMut(['updated'], (c) => c.call('experience/setPinned', { id, pinned })),
    setExperienceStatus: (id, status) => expEntryMut(['expired', 'restored', 'updated'], (c) => c.call('experience/setStatus', { id, status })),
    promoteExperience: (id) => expEntryMut(['promoted'], (c) => c.call('experience/promote', { id })),
    deleteExperience: (id) => experience.runMutation((c) => c.call('experience/delete', { id }), (ev) => ev.reason === 'deleted' && ev.entryId === id, () => true),
    undoExperience: (taskId, seq) => experience.runMutation((c) => c.call('experience/undo', { taskId, seq }), (ev, r) => ev.reason === 'undo' && ev.entryId === r.entryId, (r) => r.undone && r.action !== 'already_undone'),
    cleanupExperiences: (params) => experience.runMutation(
      (c) => c.call('experience/cleanup', { ...params, projectDir: ctx.resolveProjectDir(params?.projectDir) }),
      (ev) => ev.reason === 'cleanup',
      (r) => !r.dryRun && (r.mergedCount > 0 || r.prunedExpiredCount > 0) && experience.matchesActiveDir(r.projectDir),
    ),
    exportExperiences: async (params) => ctx.requireClient().call('experience/export', { ...params, projectDir: ctx.resolveProjectDir(params?.projectDir) }),
  } satisfies Partial<SwarmActions>;
}
