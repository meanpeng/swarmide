import {
  EXPERIENCE_LIMITS,
  type AbsPath,
  type BoardSeq,
  type ExperienceCleanupAction,
  type ExperienceCleanupParams,
  type ExperienceCleanupResult,
  type ExperienceCreateParams,
  type ExperienceEntry,
  type ExperienceExportParams,
  type ExperienceExportResult,
  type ExperienceId,
  type ExperienceListParams,
  type ExperienceListResult,
  type ExperienceScopeAlert,
  type ExperienceStatus,
  type ExperienceSystemEventPayload,
  type ExperienceUndoResult,
  type ExperienceUpdatePatch,
  type RpcEvents,
  type Seat,
  type Task,
  type TaskId,
} from '@swarmide/shared';
import { KernelError } from '../errors';
import type { McpArgs } from '../mcp/schemas';
import { newId, sha256 } from '../util/ids';
import { ExperienceMcpHandlers } from './mcp-handlers';
import { exportWorkspaceExperience } from './mirror';
import type { ExperienceServiceDeps } from './ports';
import { ExperiencePromptRecall, type RecallTurnParams, type RecallTurnResult } from './prompt-recall';
import { isSimilarTitle, normalizeProjectDir } from './similarity';
import {
  CATEGORIES,
  SCOPES,
  STATUSES,
  checkEnum,
  checkText,
  mergeDetailsLosslessly,
  sanitizePaths,
  snapOf,
  snapsEqual,
  validateExperiencePatch,
} from './validation';
import { ExperienceWorkspace, resolveExperienceWorkspace } from './workspace';

export type { ExperienceServiceDeps } from './ports';
export type { RecallTurnParams, RecallTurnResult } from './prompt-recall';

export class ExperienceService {
  private readonly workspace: ExperienceWorkspace;
  private readonly prompts: ExperiencePromptRecall;
  private readonly mcp: ExperienceMcpHandlers;

  constructor(private readonly deps: ExperienceServiceDeps) {
    this.workspace = new ExperienceWorkspace(deps);
    this.prompts = new ExperiencePromptRecall(deps.store);
    this.mcp = new ExperienceMcpHandlers(deps, this.workspace);
  }

  getMirrorDir(projectDir: AbsPath): AbsPath {
    return this.workspace.getMirrorDir(projectDir);
  }
  reconcilePendingMirrors(onlyProjectDir?: AbsPath): Promise<void> {
    return this.workspace.reconcilePendingMirrors(onlyProjectDir);
  }

  publishMemberRename(dirs: AbsPath[], handle: string, taskId: TaskId): Promise<string | null> {
    return this.workspace.publishChange(dirs, 'updated', { id: '' as ExperienceId, scope: 'seat', seatHandle: handle }, taskId);
  }

  buildPromptSection(task: Task, seat: Seat): string | null {
    return this.prompts.buildPromptSection(task, seat);
  }
  clearSessionRecall(sessionId: string): void {
    this.prompts.clearSessionRecall(sessionId);
  }
  recallForTurn(params: RecallTurnParams): Promise<RecallTurnResult | null> {
    return this.prompts.recallForTurn(params);
  }
  hasTaskSeatRecorded(taskId: TaskId, seatHandle: string): boolean {
    return this.prompts.hasTaskSeatRecorded(taskId, seatHandle);
  }
  reflectionHintIfNeeded(task: Task, seatHandle: string, contextLabel: string): string | null {
    return this.prompts.reflectionHintIfNeeded(task, seatHandle, contextLabel);
  }

  mcpSearch(taskId: TaskId, seat: Seat, args: McpArgs<'experience_search'>) {
    return this.mcp.mcpSearch(taskId, seat, args);
  }
  mcpGet(taskId: TaskId, seat: Seat, args: McpArgs<'experience_get'>): Promise<{ entries: ExperienceEntry[]; note?: string }> {
    return this.mcp.mcpGet(taskId, seat, args);
  }
  mcpRecord(
    taskId: TaskId,
    seat: Seat,
    args: McpArgs<'experience_record'>,
  ): Promise<{
    ok: boolean;
    duplicate?: boolean;
    entry?: ExperienceEntry;
    existing?: Pick<ExperienceEntry, 'id' | 'title' | 'category' | 'detail' | 'paths'>;
    boardSeq?: BoardSeq;
    mirrorWarning?: string;
    message?: string;
  }> {
    return this.mcp.mcpRecord(taskId, seat, args);
  }
  mcpPromote(
    taskId: TaskId,
    seat: Seat,
    args: McpArgs<'experience_promote'>,
  ): Promise<{ ok: true; entry: ExperienceEntry; mirrorWarning?: string }> {
    return this.mcp.mcpPromote(taskId, seat, args);
  }

  async countActiveByScope(projectDir: AbsPath): Promise<{ shared: number; bySeat: Map<string, number> }> {
    const { normDir, repoKey } = await resolveExperienceWorkspace(projectDir);
    const counts = this.deps.store.experience.countActiveByScope(normDir, repoKey);
    let shared = 0;
    const bySeat = new Map<string, number>();
    for (const c of counts) {
      if (c.scope === 'shared') shared += c.activeCount;
      else if (c.seatHandle) bySeat.set(c.seatHandle, c.activeCount);
    }
    return { shared, bySeat };
  }

  async list(params: ExperienceListParams): Promise<ExperienceListResult> {
    if (!params?.projectDir?.trim()) throw new KernelError('bad_request', 'projectDir is required');
    if (params.offset !== undefined && (!Number.isSafeInteger(params.offset) || params.offset < 0)) {
      throw new KernelError('bad_request', 'offset 必须为非负整数');
    }
    const { normDir, repoKey } = await resolveExperienceWorkspace(params.projectDir);
    const page = this.deps.store.experience.listPage({ ...params, projectDir: normDir, repoKey, status: params.status ?? 'all' });
    const overThreshold: ExperienceScopeAlert[] = this.deps.store.experience
      .countActiveByScope(normDir, repoKey)
      .filter((c) => c.activeCount > EXPERIENCE_LIMITS.CLEANUP_THRESHOLD_PER_SCOPE)
      .map((c) => ({ ...c, threshold: EXPERIENCE_LIMITS.CLEANUP_THRESHOLD_PER_SCOPE }));
    return {
      projectDir: normDir,
      mirrorDir: this.workspace.getMirrorDir(normDir),
      entries: page.entries,
      seatHandles: this.deps.store.experience.listSeatHandles(normDir, repoKey),
      overThreshold,
      totalCount: page.totalCount,
      hasMore: page.hasMore,
    };
  }

  get(id: ExperienceId): ExperienceEntry {
    const entry = this.deps.store.experience.get(id);
    if (!entry) throw new KernelError('not_found', `经验条目不存在：${id}`);
    return entry;
  }

  async create(params: ExperienceCreateParams): Promise<ExperienceEntry> {
    const { normDir, repoKey } = await this.workspace.requireProjectDir(params?.projectDir);
    const scope = checkEnum(params.scope, SCOPES, '经验作用域');
    const seatHandle = scope === 'shared' ? null : (params.seatHandle ?? '').trim();
    if (scope === 'seat' && !seatHandle) throw new KernelError('bad_request', '成员经验必须指定 seatHandle');
    const now = this.deps.now();
    const { inserted, dirs } = this.deps.store.tx(() => {
      const store = this.deps.store;
      const sourceTask = params.sourceTaskId ? store.tasks.getTask(params.sourceTaskId) : null;
      const sourceSeat =
        sourceTask?.projectDir && normalizeProjectDir(sourceTask.projectDir) === normDir && seatHandle
          ? store.tasks.seatByHandle(sourceTask.id, seatHandle)
          : null;
      const memberId =
        seatHandle && !sourceSeat
          ? (store.tasks.workspaceMembers(normDir).find((member) => member.handle === seatHandle)?.id ?? null)
          : (sourceSeat?.memberId ?? null);
      const row = this.deps.store.experience.insert(
        {
          id: newId('exp') as ExperienceId,
          projectDir: normDir,
          scope,
          seatHandle,
          memberId,
          category: checkEnum(params.category, CATEGORIES, '经验分类'),
          title: checkText(params.title, EXPERIENCE_LIMITS.TITLE_MAX_LEN, '经验标题', true),
          detail: checkText(params.detail, EXPERIENCE_LIMITS.DETAIL_MAX_LEN, '经验详细说明', false),
          paths: sanitizePaths(params.paths),
          status: 'active',
          pinned: Boolean(params.pinned),
          sourceTaskId: params.sourceTaskId ?? null,
          sourceSeatHandle: params.sourceSeatHandle ?? null,
          sourceModelId: null,
          sourceBackend: null,
          hitCount: 0,
          createdAt: now,
          updatedAt: now,
        },
        repoKey,
      );
      return { inserted: row, dirs: this.workspace.markAffectedDirsDirty(normDir, repoKey) };
    });
    await this.workspace.publishChange(dirs, 'created', inserted, params.sourceTaskId ?? null);
    return inserted;
  }

  async update(id: ExperienceId, patch: ExperienceUpdatePatch): Promise<ExperienceEntry> {
    const clean = validateExperiencePatch(patch as Record<string, unknown>, true);
    const preRepoKey = (await resolveExperienceWorkspace(this.get(id).projectDir)).repoKey;
    const { updated, reason, dirs } = this.deps.store.tx(() => {
      const existing = this.get(id);
      if (clean.status === 'pending') throw new KernelError('bad_request', '待确认状态由 Agent 提交目录经验时生成');
      if (existing.status === 'pending') {
        if (clean.status === 'expired') throw new KernelError('bad_request', '请删除未通过的目录经验');
        if (!(clean.paths ?? existing.paths).length) throw new KernelError('bad_request', '待确认的目录经验必须保留目录');
        if (
          clean.status === 'active' &&
          (!existing.sourceTaskId || !existing.sourceSeatHandle || !existing.sourceModelId || !existing.sourceBackend)
        )
          throw new KernelError('bad_request', '目录经验缺少来源');
      }
      const dirs = this.workspace.dirtyDirsForEntry(existing, preRepoKey);
      const next = this.deps.store.experience.update(id, clean, this.deps.now())!;
      const r: RpcEvents['experience/updated']['reason'] =
        patch.status === 'expired' && existing.status !== 'expired'
          ? 'expired'
          : patch.status === 'active' && existing.status !== 'active'
            ? 'restored'
            : 'updated';
      return { updated: next, reason: r, dirs };
    });
    await this.workspace.publishChange(dirs, reason, updated);
    return updated;
  }

  setPinned(id: ExperienceId, pinned: boolean): Promise<ExperienceEntry> {
    return this.update(id, { pinned: Boolean(pinned) });
  }
  setStatus(id: ExperienceId, status: ExperienceStatus): Promise<ExperienceEntry> {
    return this.update(id, { status: checkEnum(status, STATUSES, '经验状态') });
  }

  async delete(id: ExperienceId): Promise<{ ok: true; id: ExperienceId }> {
    const preRepoKey = (await resolveExperienceWorkspace(this.get(id).projectDir)).repoKey;
    const { existing, dirs } = this.deps.store.tx(() => {
      const row = this.get(id);
      const dirs = this.workspace.dirtyDirsForEntry(row, preRepoKey);
      this.deps.store.experience.delete(id);
      return { existing: row, dirs };
    });
    await this.workspace.publishChange(dirs, 'deleted', existing);
    return { ok: true, id };
  }

  async promote(id: ExperienceId): Promise<ExperienceEntry> {
    const preRepoKey = (await resolveExperienceWorkspace(this.get(id).projectDir)).repoKey;
    const { updated, changed, dirs } = this.deps.store.tx(() => {
      const existing = this.get(id);
      if (existing.scope === 'shared') return { updated: existing, changed: false, dirs: [] as AbsPath[] };
      const dirs = this.workspace.dirtyDirsForEntry(existing, preRepoKey);
      return {
        updated: this.deps.store.experience.update(id, { scope: 'shared', seatHandle: null }, this.deps.now())!,
        changed: true,
        dirs,
      };
    });
    if (changed) await this.workspace.publishChange(dirs, 'promoted', updated);
    return updated;
  }

  async undoBoardEvent(taskId: TaskId, seq: BoardSeq): Promise<ExperienceUndoResult> {
    const { store } = this.deps,
      now = this.deps.now();
    const preRec = store.experience.getUndoLog(taskId, seq);
    const preRepoKey = preRec ? (await resolveExperienceWorkspace(normalizeProjectDir(preRec.projectDir))).repoKey : null;
    const out = store.tx(() => {
      const ev = store.board.getEvent(taskId, seq);
      if (!ev || ev.kind !== 'system') throw new KernelError('not_found', `未找到经验记录事件 #${seq}`);
      const payload = ev.payload as Partial<ExperienceSystemEventPayload> | null;
      if (!payload || payload.type !== 'experience_recorded' || !payload.entryId)
        throw new KernelError('bad_request', `事件 #${seq} 不是可撤销的经验沉淀记录`);
      const rec = store.experience.getUndoLog(taskId, seq);
      if (payload.undone || rec?.undone)
        return { already: true as const, entryId: payload.entryId, entry: store.experience.get(payload.entryId) };
      if (!rec) throw new KernelError('conflict', '该历史经验记录缺少变更快照，请手动编辑或删除');
      const current = store.experience.get(payload.entryId);
      if (!current) throw new KernelError('conflict', '该经验条目已被删除，无法撤销较早的记录');
      const currentVersion = store.experience.getVersion(payload.entryId);
      const versionMismatch = rec.afterVersion > 0 && currentVersion !== rec.afterVersion;
      if (versionMismatch || !snapsEqual(snapOf(current), rec.after))
        throw new KernelError('conflict', '该经验条目在本次记录后已被修改、置顶或提升，已保留当前内容');
      const projectDir = normalizeProjectDir(rec.projectDir);
      const existingRepoKey = store.experience.getRepoKey(payload.entryId);
      const dirs = this.workspace.markAffectedDirsDirty(projectDir, preRepoKey, [current.projectDir], [existingRepoKey]);
      let resultAction: 'deleted' | 'restored',
        finalEntry: ExperienceEntry | null = null;
      if (rec.action === 'created') {
        store.experience.delete(payload.entryId);
        resultAction = 'deleted';
      } else {
        if (!rec.before) throw new KernelError('conflict', '缺少变更前快照，无法恢复');
        finalEntry = store.experience.update(payload.entryId, rec.before, now, rec.beforeVersion > 0 ? rec.beforeVersion : undefined);
        resultAction = 'restored';
      }
      store.experience.markUndoLogUndone(taskId, seq, now);
      return {
        already: false as const,
        entryId: payload.entryId,
        resultAction,
        finalEntry,
        dirs,
        scope: payload.scope!,
        seatHandle: payload.seatHandle ?? null,
      };
    });
    if (out.already) return { ok: true, undone: false, entryId: out.entryId, action: 'already_undone', entry: out.entry, seq };
    const updatedEv = store.board.getEvent(taskId, seq);
    if (updatedEv) this.deps.emit('board/updated', { event: updatedEv });
    await this.workspace.publishChange(
      out.dirs,
      'undo',
      out.finalEntry ?? { id: out.entryId, scope: out.scope, seatHandle: out.seatHandle },
      taskId,
    );
    return { ok: true, undone: true, entryId: out.entryId, action: out.resultAction, entry: out.finalEntry, seq };
  }

  async cleanup(params: ExperienceCleanupParams): Promise<ExperienceCleanupResult> {
    const { normDir, repoKey } = await this.workspace.requireProjectDir(params?.projectDir),
      dryRun = Boolean(params.dryRun);
    const minAgeMs = Math.max(0, Number(params.pruneExpiredOlderThanDays ?? 0)) * 86_400_000,
      now = this.deps.now();
    let mutated = false;
    const result = this.deps.store.tx(() => {
      const candidates = this.deps.store.experience.listAllInScope({
        projectDir: normDir,
        repoKey,
        scope: params.scope,
        seatHandle: params.seatHandle,
        status: 'all',
      });
      const groups = new Map<string, ExperienceEntry[]>();
      for (const e of candidates) {
        const k = `${e.scope}:${e.memberId ?? e.seatHandle ?? ''}`;
        (groups.get(k) ?? groups.set(k, []).get(k)!).push(e);
      }
      const actions: ExperienceCleanupAction[] = [],
        toDelete = new Set<ExperienceId>(),
        keepUpdates = new Map<ExperienceId, { detail: string; paths: string[] }>();
      let mergedCount = 0,
        prunedExpiredCount = 0,
        protectedPinnedCount = 0;

      for (const group of groups.values()) {
        const active = group
          .filter((e) => e.status === 'active')
          .sort((a, b) => (a.pinned !== b.pinned ? (a.pinned ? -1 : 1) : b.hitCount - a.hitCount || b.updatedAt - a.updatedAt));
        const kept: ExperienceEntry[] = [],
          details = new Map<ExperienceId, string>(),
          paths = new Map<ExperienceId, string[]>();
        const merged = new Map<ExperienceId, { dups: ExperienceEntry[]; distinct: boolean }>();
        for (const item of active) {
          const match = kept.find((k) => isSimilarTitle(k.title, item.title));
          if (!match || item.pinned) {
            if (match && item.pinned) protectedPinnedCount++;
            kept.push(item);
            details.set(item.id, item.detail);
            paths.set(item.id, [...item.paths]);
            continue;
          }
          const dm = mergeDetailsLosslessly(details.get(match.id)!, item.detail);
          const pm = [...new Set([...paths.get(match.id)!, ...item.paths])];
          if (!dm || pm.length > EXPERIENCE_LIMITS.MAX_PATHS) {
            kept.push(item);
            details.set(item.id, item.detail);
            paths.set(item.id, [...item.paths]);
            continue;
          }
          details.set(match.id, dm.merged);
          paths.set(match.id, pm);
          const rec = merged.get(match.id) ?? { dups: [], distinct: false };
          rec.dups.push(item);
          if (dm.distinct) rec.distinct = true;
          merged.set(match.id, rec);
          toDelete.add(item.id);
        }
        for (const [keepId, rec] of merged) {
          const keepEntry = kept.find((k) => k.id === keepId)!;
          const d = details.get(keepId)!,
            p = paths.get(keepId)!;
          if (d !== keepEntry.detail || p.length !== keepEntry.paths.length) keepUpdates.set(keepId, { detail: d, paths: p });
          mergedCount += rec.dups.length;
          actions.push({
            kind: 'merge_duplicate',
            keepId,
            keepTitle: keepEntry.title,
            removeIds: rec.dups.map((x) => x.id),
            removeTitles: rec.dups.map((x) => x.title),
            reason: rec.distinct
              ? `与保留条目「${keepEntry.title}」高度相似，已无损合并差异说明与关联路径`
              : `与保留条目「${keepEntry.title}」高度相似且说明重复，合并关联路径并移除冗余项`,
          });
        }
        const expired = group.filter((e) => {
          if (e.status !== 'expired') return false;
          if (e.pinned) {
            protectedPinnedCount++;
            return false;
          }
          return !(minAgeMs > 0 && now - e.updatedAt < minAgeMs);
        });
        for (const e of expired) toDelete.add(e.id);
        if (expired.length > 0) {
          prunedExpiredCount += expired.length;
          actions.push({
            kind: 'prune_expired',
            keepId: null,
            keepTitle: null,
            removeIds: expired.map((e) => e.id),
            removeTitles: expired.map((e) => e.title),
            reason: '清理已标记过期的非置顶经验条目',
          });
        }
      }
      const byId = new Map(candidates.map((c) => [c.id, c]));
      const involved = [
        ...new Set([...toDelete, ...keepUpdates.keys(), ...actions.flatMap((a) => [...(a.keepId ? [a.keepId] : []), ...a.removeIds])]),
      ].sort();
      const planToken = sha256(
        JSON.stringify({
          normDir,
          scope: params.scope ?? null,
          seatHandle: params.seatHandle ?? null,
          minAgeMs,
          protectedPinnedCount,
          actions,
          updates: [...keepUpdates],
          deletes: [...toDelete],
          state: involved.map((id) => {
            const e = byId.get(id);
            return e ? [id, e.updatedAt, snapOf(e)] : [id];
          }),
        }),
      ).slice(0, 32);
      if (!dryRun && params.expectedPlanToken !== undefined && params.expectedPlanToken !== planToken)
        throw new KernelError('conflict', '整理预览已过期（期间经验库已发生变化），已中止执行，请刷新预览后重新确认');
      let affectedDirs: AbsPath[] = [];
      if (!dryRun && (toDelete.size > 0 || keepUpdates.size > 0)) {
        const mutatedIds = [...new Set([...keepUpdates.keys(), ...toDelete])];
        const extraDirs = mutatedIds.map((id) => byId.get(id)?.projectDir).filter((d): d is AbsPath => Boolean(d));
        const extraRepoKeys = mutatedIds.map((id) => this.deps.store.experience.getRepoKey(id));
        affectedDirs = this.workspace.markAffectedDirsDirty(normDir, repoKey, extraDirs, extraRepoKeys);
        for (const [id, upd] of keepUpdates) this.deps.store.experience.update(id, upd, now);
        for (const id of toDelete) this.deps.store.experience.delete(id);
        mutated = true;
      }
      return {
        res: { projectDir: normDir, dryRun, mergedCount, prunedExpiredCount, protectedPinnedCount, actions, planToken },
        affectedDirs,
      };
    });
    if (mutated) await this.workspace.publishChange(result.affectedDirs, 'cleanup');
    return result.res;
  }

  async exportToWorkspace(params: ExperienceExportParams): Promise<ExperienceExportResult> {
    const { normDir, repoKey } = await this.workspace.requireProjectDir(params?.projectDir);
    return exportWorkspaceExperience(normDir, params.targetSubdir, this.deps.store.experience.listAllInWorkspace(normDir, repoKey));
  }
}
