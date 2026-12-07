import { EXPERIENCE_LIMITS, type AbsPath, type ExperienceCategory, type ExperienceEntry, type ExperienceId, type MemberId, type TaskId } from '@swarmide/shared';
import type { Store } from '../db/store';
import { mergeDetailsLosslessly } from './validation';
import type { ExperienceWorkspace } from './workspace';

export class ExperienceMemberMerge {
  constructor(private readonly store: Store, private readonly workspace: ExperienceWorkspace) {}

  /** Independent per-ID experience merge (must be called inside the caller's SQLite tx with pre-resolved `repoKey`). */
  mergeInTx(projectDir: AbsPath, sourceId: MemberId, targetId: MemberId, targetHandle: string, now: number, repoKey: string | null): { migrated: number; deduplicated: number; dirs: AbsPath[] } {
    if (sourceId === targetId) return { migrated: 0, deduplicated: 0, dirs: [] };
    const { store } = this;
    const sourceEntries = store.experience.listForMember(sourceId, 'all');
    if (!sourceEntries.length) return { migrated: 0, deduplicated: 0, dirs: [] };
    const targetActive = store.experience.listForMember(targetId, 'active');
    const normKey = (category: ExperienceCategory, title: string) => `${category}\u0000${title.trim().toLowerCase()}`;
    const targetByKey = new Map<string, ExperienceEntry>();
    for (const e of targetActive) {
      const k = normKey(e.category, e.title);
      if (!targetByKey.has(k)) targetByKey.set(k, e);
    }

    let migrated = 0;
    let deduplicated = 0;
    const extraDirs: AbsPath[] = [];
    const extraRepoKeys: (string | null)[] = [];

    for (const src of sourceEntries) {
      extraDirs.push(src.projectDir);
      extraRepoKeys.push(store.experience.getRepoKey(src.id));
      const key = normKey(src.category, src.title);
      const existingTarget = src.status === 'active' ? targetByKey.get(key) : undefined;
      if (existingTarget) {
        const mergedDetail = mergeDetailsLosslessly(existingTarget.detail, src.detail);
        const mergedPaths = [...new Set([...existingTarget.paths, ...src.paths])];
        if (mergedDetail && mergedPaths.length <= EXPERIENCE_LIMITS.MAX_PATHS) {
          const nextPinned = existingTarget.pinned || src.pinned;
          if (mergedDetail.merged !== existingTarget.detail || mergedPaths.length !== existingTarget.paths.length || nextPinned !== existingTarget.pinned) {
            const updatedTarget = store.experience.update(existingTarget.id, { detail: mergedDetail.merged, paths: mergedPaths, pinned: nextPinned }, now);
            if (updatedTarget) targetByKey.set(key, updatedTarget);
          }
          store.experience.update(src.id, { memberId: targetId, seatHandle: targetHandle, status: 'expired' }, now);
          deduplicated++;
          continue;
        }
      }
      const moved = store.experience.update(src.id, { memberId: targetId, seatHandle: targetHandle }, now);
      migrated++;
      if (moved && moved.status === 'active' && !targetByKey.has(key)) targetByKey.set(key, moved);
    }

    const dirs = (migrated > 0 || deduplicated > 0)
      ? this.workspace.markAffectedDirsDirty(projectDir, repoKey, extraDirs, extraRepoKeys)
      : [];
    return { migrated, deduplicated, dirs };
  }

  async publishSeatMerge(dirs: readonly AbsPath[], sourceHandle: string, targetHandle: string, taskId: TaskId | null = null): Promise<void> {
    for (const dir of dirs) {
      this.workspace.emitUpdated(dir, 'updated', { id: '' as ExperienceId, scope: 'seat', seatHandle: sourceHandle });
      this.workspace.emitUpdated(dir, 'updated', { id: '' as ExperienceId, scope: 'seat', seatHandle: targetHandle });
      await this.workspace.trySyncMirror(dir, taskId);
    }
  }

  count(memberId: MemberId): number {
    return this.store.experience.listForMember(memberId, 'active').length;
  }
}
