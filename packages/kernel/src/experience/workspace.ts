import type { AbsPath, ExperienceEntry, RpcEvents, TaskId } from '@swarmide/shared';
import { KernelError } from '../errors';
import { resolveMirrorDir, syncWorkspaceMirror } from './mirror';
import type { ExperienceServiceDeps } from './ports';
import { resolveRepoKey } from './repo-key';
import { normalizeProjectDir } from './similarity';

export async function resolveExperienceWorkspace(projectDir: AbsPath): Promise<{ normDir: AbsPath; repoKey: string | null }> {
  const normDir = normalizeProjectDir(projectDir);
  const repoKey = await resolveRepoKey(normDir);
  return { normDir, repoKey };
}

export class ExperienceWorkspace {
  constructor(private readonly deps: ExperienceServiceDeps) {}

  getMirrorDir(projectDir: AbsPath): AbsPath {
    return resolveMirrorDir(this.deps.dataDir, normalizeProjectDir(projectDir));
  }

  async requireProjectDir(projectDir: AbsPath | undefined): Promise<{ normDir: AbsPath; repoKey: string | null }> {
    if (!projectDir?.trim()) throw new KernelError('bad_request', 'projectDir is required');
    return resolveExperienceWorkspace(projectDir);
  }

  dirtyDirsForEntry(entry: ExperienceEntry, currentRepoKey: string | null, extraDirs: readonly AbsPath[] = []): AbsPath[] {
    const existingRepoKey = this.deps.store.experience.getRepoKey(entry.id);
    return this.markAffectedDirsDirty(entry.projectDir, currentRepoKey, extraDirs, [existingRepoKey]);
  }

  entryBelongsToWorkspace(entry: ExperienceEntry, normDir: AbsPath, repoKey: string | null): boolean {
    return entry.projectDir === normDir || Boolean(repoKey && this.deps.store.experience.getRepoKey(entry.id) === repoKey);
  }

  async trySyncMirror(projectDir: AbsPath, taskId: TaskId | null = null): Promise<string | null> {
    const { normDir: norm, repoKey } = await resolveExperienceWorkspace(projectDir);
    if (this.deps.mirrorEnabled === false) {
      this.deps.store.experience.markMirrorSynced(norm, repoKey);
      return null;
    }
    try {
      (this.deps.syncMirrorFn ?? syncWorkspaceMirror)(
        this.deps.dataDir,
        norm,
        this.deps.store.experience.listAllInWorkspace(norm, repoKey),
      );
      this.deps.store.experience.markMirrorSynced(norm, repoKey);
      return null;
    } catch (err) {
      this.deps.store.experience.bumpMirrorDirtyGen(norm, repoKey);
      const msg = err instanceof Error ? err.message : String(err);
      this.deps.emit('kernel/notice', {
        level: 'warn',
        message: `经验已保存到本地数据库，但同步 Markdown 镜像失败（将在下次操作或重启时自动补写）：${msg}`,
        taskId,
      });
      return msg;
    }
  }

  markAffectedDirsDirty(
    projectDir: AbsPath,
    repoKey: string | null,
    extraDirs: readonly AbsPath[] = [],
    extraRepoKeys: readonly (string | null | undefined)[] = [],
  ): AbsPath[] {
    const norm = normalizeProjectDir(projectDir);
    const baseDirs = [norm, ...extraDirs.map((d) => normalizeProjectDir(d))];
    const dirs = this.deps.store.experience.listMirrorDirsForRepos(baseDirs, [repoKey, ...extraRepoKeys]);
    for (const dir of dirs) {
      this.deps.store.experience.bumpMirrorDirtyGen(dir, dir === norm ? repoKey : null);
    }
    return dirs;
  }

  async publishChange(
    dirs: readonly AbsPath[],
    reason: RpcEvents['experience/updated']['reason'],
    entry?: Pick<ExperienceEntry, 'id' | 'scope' | 'seatHandle'> | null,
    taskId: TaskId | null = null,
  ): Promise<string | null> {
    let firstWarning: string | null = null;
    for (const dir of dirs) {
      this.emitUpdated(dir, reason, entry);
      const warn = await this.trySyncMirror(dir, taskId);
      if (warn && !firstWarning) firstWarning = warn;
    }
    return firstWarning;
  }

  async reconcilePendingMirrors(onlyProjectDir?: AbsPath): Promise<void> {
    if (this.deps.mirrorEnabled === false) return;
    const target = onlyProjectDir ? normalizeProjectDir(onlyProjectDir) : null;
    for (const dir of this.deps.store.experience.listMirrorDirtyDirs()) if (!target || dir === target) await this.trySyncMirror(dir);
  }

  emitUpdated(
    projectDir: AbsPath,
    reason: RpcEvents['experience/updated']['reason'],
    entry?: Pick<ExperienceEntry, 'id' | 'scope' | 'seatHandle'> | null,
  ): void {
    this.deps.emit('experience/updated', {
      projectDir,
      reason,
      entryId: entry?.id,
      scope: entry?.scope,
      seatHandle: entry?.seatHandle ?? null,
    });
  }
}
