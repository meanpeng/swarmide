import crypto from 'node:crypto';
import path from 'node:path';
import {
  EXPERIENCE_CATEGORY_LABEL, EXPERIENCE_LIMITS,
  type AbsPath, type BoardEvent, type BoardSeq, type EventName, type ExperienceCategory,
  type ExperienceCleanupAction, type ExperienceCleanupParams, type ExperienceCleanupResult,
  type ExperienceCreateParams, type ExperienceEntry, type ExperienceExportParams,
  type ExperienceExportResult, type ExperienceId, type ExperienceListParams,
  type ExperienceListResult, type ExperienceScope, type ExperienceScopeAlert,
  type ExperienceSnapshot, type ExperienceStatus, type ExperienceSystemEventPayload,
  type ExperienceUndoResult, type ExperienceUpdatePatch, type RpcEvents,
  type Seat, type SeatId, type Task, type TaskId,
} from '@swarmide/shared';
import type { Store } from '../db/store';
import { KernelError } from '../errors';
import { newId } from '../util/ids';
import { exportWorkspaceExperience, resolveMirrorDir, syncWorkspaceMirror } from './mirror';
import { isSimilarTitle, normalizeProjectDir } from './similarity';

const CATEGORIES = new Set<ExperienceCategory>(['convention', 'pitfall', 'playbook', 'preference']);
const SCOPES = new Set<ExperienceScope>(['shared', 'seat']);
const STATUSES = new Set<ExperienceStatus>(['active', 'expired']);
const MAX_PATH_LEN = 200;

export interface ExperienceServiceDeps {
  readonly store: Store;
  readonly dataDir: AbsPath;
  readonly mirrorEnabled?: boolean;
  readonly syncMirrorFn?: (dataDir: AbsPath, projectDir: AbsPath, entries: ExperienceEntry[]) => AbsPath;
  now(): number;
  emit<E extends EventName>(event: E, payload: RpcEvents[E]): void;
  getActiveTurnKey(seatId: SeatId): string | null;
}

const snapOf = (e: ExperienceEntry): ExperienceSnapshot => ({
  scope: e.scope, seatHandle: e.seatHandle, category: e.category, title: e.title,
  detail: e.detail, paths: [...e.paths], status: e.status, pinned: e.pinned,
});

const snapsEqual = (a: ExperienceSnapshot, b: ExperienceSnapshot) =>
  a.scope === b.scope && a.seatHandle === b.seatHandle && a.category === b.category &&
  a.title === b.title && a.detail === b.detail && a.status === b.status && a.pinned === b.pinned &&
  a.paths.length === b.paths.length && a.paths.every((p, i) => p === b.paths[i]);

function sanitizePaths(paths: unknown): string[] {
  if (!Array.isArray(paths)) return [];
  const seen = new Set<string>(), out: string[] = [];
  for (const raw of paths) {
    if (typeof raw !== 'string') continue;
    if (/[\r\n\0\x00-\x1f\x7f]/.test(raw)) throw new KernelError('bad_request', '关联路径不能包含换行或控制字符');
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (path.isAbsolute(trimmed) || trimmed.startsWith('~') || /^[a-zA-Z]:[\\/]/.test(trimmed))
      throw new KernelError('bad_request', `关联路径必须为工作区内相对路径：${trimmed}`);
    const norm = trimmed.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
    if (!norm) continue;
    if (norm.split('/').some((s) => s === '..' || s === '.')) throw new KernelError('bad_request', `关联路径不允许包含 .. 或 . 目录段：${trimmed}`);
    if ([...norm].length > MAX_PATH_LEN) throw new KernelError('bad_request', `单条关联路径长度不能超过 ${MAX_PATH_LEN} 字符`);
    if (!seen.has(norm)) { seen.add(norm); out.push(norm); if (out.length >= EXPERIENCE_LIMITS.MAX_PATHS) break; }
  }
  return out;
}

function checkEnum<T extends string>(v: unknown, set: Set<T>, label: string): T {
  if (typeof v !== 'string' || !set.has(v as T)) throw new KernelError('bad_request', `无效的${label}：${String(v)}`);
  return v as T;
}

function checkText(raw: unknown, max: number, label: string, singleLine: boolean): string {
  const s = typeof raw === 'string' ? (singleLine ? raw.replace(/\s+/g, ' ').trim() : raw.trim()) : '';
  if (!s) throw new KernelError('bad_request', `${label}不能为空`);
  if ([...s].length > max) throw new KernelError('bad_request', `${label}不能超过 ${max} 字（当前 ${[...s].length} 字）`);
  return s;
}

function mergeDetailsLosslessly(keep: string, dup: string): { merged: string; distinct: boolean } | null {
  const nk = keep.replace(/\r\n/g, '\n').trim(), nd = dup.replace(/\r\n/g, '\n').trim();
  if (!nd || nk === nd) return { merged: keep, distinct: false };
  const combined = `${keep.trim()}\n补充：${dup.trim()}`;
  return [...combined].length <= EXPERIENCE_LIMITS.DETAIL_MAX_LEN ? { merged: combined, distinct: true } : null;
}

export class ExperienceService {
  private readonly turnWrites = new Map<string, number>();
  constructor(private readonly deps: ExperienceServiceDeps) {}

  getMirrorDir(projectDir: AbsPath): AbsPath { return resolveMirrorDir(this.deps.dataDir, normalizeProjectDir(projectDir)); }

  private trySyncMirror(projectDir: AbsPath, taskId: TaskId | null = null): string | null {
    const norm = normalizeProjectDir(projectDir);
    if (this.deps.mirrorEnabled === false) { this.deps.store.experience.markMirrorSynced(norm); return null; }
    try {
      (this.deps.syncMirrorFn ?? syncWorkspaceMirror)(this.deps.dataDir, norm, this.deps.store.experience.listAllInWorkspace(norm));
      this.deps.store.experience.markMirrorSynced(norm);
      return null;
    } catch (err) {
      this.deps.store.experience.bumpMirrorDirtyGen(norm);
      const msg = err instanceof Error ? err.message : String(err);
      this.deps.emit('kernel/notice', { level: 'warn', message: `经验已保存到本地数据库，但同步 Markdown 镜像失败（将在下次操作或重启时自动补写）：${msg}`, taskId });
      return msg;
    }
  }

  reconcilePendingMirrors(onlyProjectDir?: AbsPath): void {
    if (this.deps.mirrorEnabled === false) return;
    const target = onlyProjectDir ? normalizeProjectDir(onlyProjectDir) : null;
    for (const dir of this.deps.store.experience.listMirrorDirtyDirs()) if (!target || dir === target) this.trySyncMirror(dir);
  }

  afterSeatHandleMigration(projectDir: AbsPath, newHandle: string, taskId: TaskId | null = null): void {
    const norm = normalizeProjectDir(projectDir);
    this.trySyncMirror(norm, taskId);
    this.emitUpdated(norm, 'updated', { id: '' as ExperienceId, scope: 'seat', seatHandle: newHandle });
  }

  private emitUpdated(projectDir: AbsPath, reason: RpcEvents['experience/updated']['reason'], entry?: Pick<ExperienceEntry, 'id' | 'scope' | 'seatHandle'> | null): void {
    this.deps.emit('experience/updated', { projectDir, reason, entryId: entry?.id, scope: entry?.scope, seatHandle: entry?.seatHandle ?? null });
  }

  private assertTurnQuota(taskId: TaskId, seatId: SeatId): { key: string; used: number } {
    const key = `${taskId}:${seatId}:${this.deps.getActiveTurnKey(seatId) ?? 'standalone'}`;
    const used = this.turnWrites.get(key) ?? 0;
    if (used >= EXPERIENCE_LIMITS.MAX_WRITES_PER_TURN)
      throw new KernelError('conflict', `本回合经验写入已达上限（${EXPERIENCE_LIMITS.MAX_WRITES_PER_TURN} 条），请合并精炼或下一回合再记录`);
    return { key, used };
  }

  private bumpTurnWrite(key: string, next: number): void {
    if (this.turnWrites.size >= 1000 && !this.turnWrites.has(key)) { const k = this.turnWrites.keys().next().value; if (k !== undefined) this.turnWrites.delete(k); }
    this.turnWrites.set(key, next);
  }

  buildPromptSection(task: Task, seat: Seat): string | null {
    if (!task.projectDir) return null;
    const normDir = normalizeProjectDir(task.projectDir);
    const shared = this.deps.store.experience.listForPrompt(normDir, 'shared', null, EXPERIENCE_LIMITS.SHARED_PROMPT_LIMIT);
    const own = this.deps.store.experience.listForPrompt(normDir, 'seat', seat.handle, EXPERIENCE_LIMITS.SEAT_PROMPT_LIMIT);
    const lines = ['【工作区项目经验索引】'];
    const addBlock = (label: string, unit: string, block: { entries: ExperienceEntry[]; total: number }) => {
      if (block.entries.length === 0) return;
      lines.push(`${label}（展示 ${block.entries.length}/${block.total} 条）：`);
      for (const e of block.entries) lines.push(`- [${e.id}] ${e.pinned ? '[置顶]' : ''}[${EXPERIENCE_CATEGORY_LABEL[e.category] ?? e.category}] ${e.title}${e.paths.length ? `（${e.paths.slice(0, 2).join(', ')}）` : ''}`);
      if (block.total > block.entries.length) lines.push(`（另有 ${block.total - block.entries.length} 条${unit}未展开）`);
    };
    addBlock('工作区公共经验', '公共经验', shared);
    addBlock(`本岗位「${seat.handle}」经验`, '本岗位经验', own);
    if (shared.entries.length === 0 && own.entries.length === 0) lines.push('当前工作区尚无已沉淀经验。');
    const roleGuidance = seat.role === 'lead'
      ? '不限于技术细节，凡是有利于把任务干好干稳的可复用经验都值得用 experience_record 沉淀（如派活与目录隔离策略、突发故障/卡死/额度受阻应急处置、资源与上下文节奏协调、审查仲裁口径、用户沟通与验收偏好等）'
      : seat.access === 'read'
        ? '不限于代码细节，凡是能提升审查质量与效率的可复用经验都值得用 experience_record 沉淀（如高频真缺陷模式、假阳性/脱离前提避坑、只读复验技巧、项目架构红线与协作约定等）'
        : '不限于纯技术细节，凡是有利于高效交付的可复用经验都值得用 experience_record 沉淀（如排障踩坑、模块约定、验证提速套路、上下游接口对齐与防返工协作习惯、用户偏好等）';
    lines.push(`经验使用与沉淀准则：遇到相似场景时先用 experience_get 按编号读详情或 experience_search 检索；${roleGuidance}。每条写清可复用的做法。`);
    return lines.join('\n');
  }

  reflectionHintIfNeeded(task: Task, seatHandle: string, contextLabel: string): string | null {
    if (!task.projectDir || this.deps.store.experience.hasTaskSeatRecorded(task.id, seatHandle)) return null;
    return `${contextLabel}；若本次有可跨会话复用的实战经验（不限技术，含派活协调、突发处置、排障踩坑、审查/验证套路或用户偏好），可按需用 experience_record 记录 1-2 条精炼经验（无新发现则忽略）。`;
  }

  list(params: ExperienceListParams): ExperienceListResult {
    if (!params?.projectDir?.trim()) throw new KernelError('bad_request', 'projectDir is required');
    if (params.offset !== undefined && (!Number.isSafeInteger(params.offset) || params.offset < 0)) throw new KernelError('bad_request', 'offset 必须为非负整数');
    const normDir = normalizeProjectDir(params.projectDir);
    this.reconcilePendingMirrors(normDir);
    const page = this.deps.store.experience.listPage({ ...params, projectDir: normDir, status: params.status ?? 'all' });
    const overThreshold: ExperienceScopeAlert[] = this.deps.store.experience.countActiveByScope(normDir)
      .filter((c) => c.activeCount > EXPERIENCE_LIMITS.CLEANUP_THRESHOLD_PER_SCOPE)
      .map((c) => ({ ...c, threshold: EXPERIENCE_LIMITS.CLEANUP_THRESHOLD_PER_SCOPE }));
    return { projectDir: normDir, mirrorDir: this.getMirrorDir(normDir), entries: page.entries, seatHandles: this.deps.store.experience.listSeatHandles(normDir), overThreshold, totalCount: page.totalCount, hasMore: page.hasMore };
  }

  get(id: ExperienceId): ExperienceEntry {
    const entry = this.deps.store.experience.get(id);
    if (!entry) throw new KernelError('not_found', `经验条目不存在：${id}`);
    return entry;
  }

  create(params: ExperienceCreateParams): ExperienceEntry {
    if (!params?.projectDir?.trim()) throw new KernelError('bad_request', 'projectDir is required');
    const normDir = normalizeProjectDir(params.projectDir);
    const scope = checkEnum(params.scope, SCOPES, '经验作用域');
    const seatHandle = scope === 'shared' ? null : (params.seatHandle ?? '').trim();
    if (scope === 'seat' && !seatHandle) throw new KernelError('bad_request', '岗位经验必须指定 seatHandle');
    const now = this.deps.now();
    const inserted = this.deps.store.tx(() => {
      const row = this.deps.store.experience.insert({
        id: newId('exp') as ExperienceId, projectDir: normDir, scope, seatHandle,
        category: checkEnum(params.category, CATEGORIES, '经验分类'),
        title: checkText(params.title, EXPERIENCE_LIMITS.TITLE_MAX_LEN, '经验标题', true),
        detail: checkText(params.detail, EXPERIENCE_LIMITS.DETAIL_MAX_LEN, '经验详细说明', false),
        paths: sanitizePaths(params.paths), status: 'active', pinned: Boolean(params.pinned),
        sourceTaskId: params.sourceTaskId ?? null, sourceSeatHandle: params.sourceSeatHandle ?? null,
        sourceModelId: null, sourceBackend: null, hitCount: 0, createdAt: now, updatedAt: now,
      });
      this.deps.store.experience.bumpMirrorDirtyGen(normDir);
      return row;
    });
    this.emitUpdated(normDir, 'created', inserted);
    this.trySyncMirror(normDir, params.sourceTaskId ?? null);
    return inserted;
  }

  update(id: ExperienceId, patch: ExperienceUpdatePatch): ExperienceEntry {
    const clean: Partial<Pick<ExperienceEntry, 'category' | 'title' | 'detail' | 'paths' | 'status' | 'pinned'>> = {};
    if (patch.category !== undefined) clean.category = checkEnum(patch.category, CATEGORIES, '经验分类');
    if (patch.title !== undefined) clean.title = checkText(patch.title, EXPERIENCE_LIMITS.TITLE_MAX_LEN, '经验标题', true);
    if (patch.detail !== undefined) clean.detail = checkText(patch.detail, EXPERIENCE_LIMITS.DETAIL_MAX_LEN, '经验详细说明', false);
    if (patch.paths !== undefined) clean.paths = sanitizePaths(patch.paths);
    if (patch.status !== undefined) clean.status = checkEnum(patch.status, STATUSES, '经验状态');
    if (patch.pinned !== undefined) clean.pinned = Boolean(patch.pinned);
    const { updated, reason } = this.deps.store.tx(() => {
      const existing = this.deps.store.experience.get(id);
      if (!existing) throw new KernelError('not_found', `经验条目不存在：${id}`);
      const next = this.deps.store.experience.update(id, clean, this.deps.now())!;
      this.deps.store.experience.bumpMirrorDirtyGen(next.projectDir);
      const r: RpcEvents['experience/updated']['reason'] = patch.status === 'expired' && existing.status !== 'expired' ? 'expired' : patch.status === 'active' && existing.status !== 'active' ? 'restored' : 'updated';
      return { updated: next, reason: r };
    });
    this.emitUpdated(updated.projectDir, reason, updated);
    this.trySyncMirror(updated.projectDir);
    return updated;
  }

  setPinned(id: ExperienceId, pinned: boolean): ExperienceEntry { return this.update(id, { pinned: Boolean(pinned) }); }
  setStatus(id: ExperienceId, status: ExperienceStatus): ExperienceEntry { return this.update(id, { status: checkEnum(status, STATUSES, '经验状态') }); }

  delete(id: ExperienceId): { ok: true; id: ExperienceId } {
    const existing = this.deps.store.tx(() => {
      const row = this.deps.store.experience.get(id);
      if (!row) throw new KernelError('not_found', `经验条目不存在：${id}`);
      this.deps.store.experience.delete(id);
      this.deps.store.experience.bumpMirrorDirtyGen(row.projectDir);
      return row;
    });
    this.emitUpdated(existing.projectDir, 'deleted', existing);
    this.trySyncMirror(existing.projectDir);
    return { ok: true, id };
  }

  promote(id: ExperienceId): ExperienceEntry {
    const { updated, changed } = this.deps.store.tx(() => {
      const existing = this.deps.store.experience.get(id);
      if (!existing) throw new KernelError('not_found', `经验条目不存在：${id}`);
      if (existing.scope === 'shared') return { updated: existing, changed: false };
      const next = this.deps.store.experience.update(id, { scope: 'shared', seatHandle: null }, this.deps.now())!;
      this.deps.store.experience.bumpMirrorDirtyGen(next.projectDir);
      return { updated: next, changed: true };
    });
    if (changed) { this.emitUpdated(updated.projectDir, 'promoted', updated); this.trySyncMirror(updated.projectDir); }
    return updated;
  }

  undoBoardEvent(taskId: TaskId, seq: BoardSeq): ExperienceUndoResult {
    const { store } = this.deps, now = this.deps.now();
    const out = store.tx(() => {
      const ev = store.getEvent(taskId, seq);
      if (!ev || ev.kind !== 'system') throw new KernelError('not_found', `未找到经验记录事件 #${seq}`);
      const payload = ev.payload as Partial<ExperienceSystemEventPayload> | null;
      if (!payload || payload.type !== 'experience_recorded' || !payload.entryId) throw new KernelError('bad_request', `事件 #${seq} 不是可撤销的经验沉淀记录`);
      const rec = store.experience.getUndoLog(taskId, seq);
      if (payload.undone || rec?.undone) return { already: true as const, entryId: payload.entryId, entry: store.experience.get(payload.entryId) };
      if (!rec) throw new KernelError('conflict', '该历史经验记录缺少变更快照，请手动编辑或删除');
      const current = store.experience.get(payload.entryId);
      if (!current) throw new KernelError('conflict', '该经验条目已被删除，无法撤销较早的记录');
      const currentVersion = store.experience.getVersion(payload.entryId);
      const versionMismatch = rec.afterVersion > 0 && currentVersion !== rec.afterVersion;
      if (versionMismatch || !snapsEqual(snapOf(current), rec.after)) throw new KernelError('conflict', '该经验条目在本次记录后已被修改、置顶或提升，已保留当前内容');
      let resultAction: 'deleted' | 'restored', finalEntry: ExperienceEntry | null = null;
      if (rec.action === 'created') { store.experience.delete(payload.entryId); resultAction = 'deleted'; }
      else {
        if (!rec.before) throw new KernelError('conflict', '缺少变更前快照，无法恢复');
        finalEntry = store.experience.update(payload.entryId, rec.before, now, rec.beforeVersion > 0 ? rec.beforeVersion : undefined);
        resultAction = 'restored';
      }
      const projectDir = normalizeProjectDir(rec.projectDir);
      store.experience.markUndoLogUndone(taskId, seq, now);
      store.updateEventPayload(taskId, seq, {
        type: 'experience_recorded', action: rec.action, entryId: payload.entryId, projectDir, scope: payload.scope!,
        seatHandle: payload.seatHandle ?? null, category: payload.category!, title: payload.title!, undone: true, undoneAt: now,
        actorSeatId: payload.actorSeatId!, actorHandle: payload.actorHandle!,
      } satisfies ExperienceSystemEventPayload);
      store.experience.bumpMirrorDirtyGen(projectDir);
      return { already: false as const, entryId: payload.entryId, resultAction, finalEntry, projectDir, scope: payload.scope!, seatHandle: payload.seatHandle ?? null };
    });
    if (out.already) return { ok: true, undone: false, entryId: out.entryId, action: 'already_undone', entry: out.entry, seq };
    const updatedEv = store.getEvent(taskId, seq);
    if (updatedEv) this.deps.emit('board/updated', { event: updatedEv });
    this.emitUpdated(out.projectDir, 'undo', out.finalEntry ?? { id: out.entryId, scope: out.scope, seatHandle: out.seatHandle });
    this.trySyncMirror(out.projectDir, taskId);
    return { ok: true, undone: true, entryId: out.entryId, action: out.resultAction, entry: out.finalEntry, seq };
  }

  cleanup(params: ExperienceCleanupParams): ExperienceCleanupResult {
    if (!params?.projectDir?.trim()) throw new KernelError('bad_request', 'projectDir is required');
    const normDir = normalizeProjectDir(params.projectDir), dryRun = Boolean(params.dryRun);
    const minAgeMs = Math.max(0, Number(params.pruneExpiredOlderThanDays ?? 0)) * 86_400_000, now = this.deps.now();
    let mutated = false;
    const result = this.deps.store.tx(() => {
      const candidates = this.deps.store.experience.listAllInScope({ projectDir: normDir, scope: params.scope, seatHandle: params.seatHandle, status: 'all' });
      const groups = new Map<string, ExperienceEntry[]>();
      for (const e of candidates) { const k = `${e.scope}:${e.seatHandle ?? ''}`; (groups.get(k) ?? groups.set(k, []).get(k)!).push(e); }
      const actions: ExperienceCleanupAction[] = [], toDelete = new Set<ExperienceId>(), keepUpdates = new Map<ExperienceId, { detail: string; paths: string[] }>();
      let mergedCount = 0, prunedExpiredCount = 0, protectedPinnedCount = 0;

      for (const group of groups.values()) {
        const active = group.filter((e) => e.status === 'active').sort((a, b) => (a.pinned !== b.pinned ? (a.pinned ? -1 : 1) : b.hitCount - a.hitCount || b.updatedAt - a.updatedAt));
        const kept: ExperienceEntry[] = [], details = new Map<ExperienceId, string>(), paths = new Map<ExperienceId, string[]>();
        const merged = new Map<ExperienceId, { dups: ExperienceEntry[]; distinct: boolean }>();
        for (const item of active) {
          const match = kept.find((k) => isSimilarTitle(k.title, item.title));
          if (!match || item.pinned) { if (match && item.pinned) protectedPinnedCount++; kept.push(item); details.set(item.id, item.detail); paths.set(item.id, [...item.paths]); continue; }
          const dm = mergeDetailsLosslessly(details.get(match.id)!, item.detail);
          const pm = [...new Set([...paths.get(match.id)!, ...item.paths])];
          if (!dm || pm.length > EXPERIENCE_LIMITS.MAX_PATHS) { kept.push(item); details.set(item.id, item.detail); paths.set(item.id, [...item.paths]); continue; }
          details.set(match.id, dm.merged); paths.set(match.id, pm);
          const rec = merged.get(match.id) ?? { dups: [], distinct: false };
          rec.dups.push(item); if (dm.distinct) rec.distinct = true;
          merged.set(match.id, rec); toDelete.add(item.id);
        }
        for (const [keepId, rec] of merged) {
          const keepEntry = kept.find((k) => k.id === keepId)!;
          const d = details.get(keepId)!, p = paths.get(keepId)!;
          if (d !== keepEntry.detail || p.length !== keepEntry.paths.length) keepUpdates.set(keepId, { detail: d, paths: p });
          mergedCount += rec.dups.length;
          actions.push({
            kind: 'merge_duplicate', keepId, keepTitle: keepEntry.title, removeIds: rec.dups.map((x) => x.id), removeTitles: rec.dups.map((x) => x.title),
            reason: rec.distinct ? `与保留条目「${keepEntry.title}」高度相似，已无损合并差异说明与关联路径` : `与保留条目「${keepEntry.title}」高度相似且说明重复，合并关联路径并移除冗余项`,
          });
        }
        const expired = group.filter((e) => {
          if (e.status !== 'expired') return false;
          if (e.pinned) { protectedPinnedCount++; return false; }
          return !(minAgeMs > 0 && now - e.updatedAt < minAgeMs);
        });
        for (const e of expired) toDelete.add(e.id);
        if (expired.length > 0) {
          prunedExpiredCount += expired.length;
          actions.push({ kind: 'prune_expired', keepId: null, keepTitle: null, removeIds: expired.map((e) => e.id), removeTitles: expired.map((e) => e.title), reason: '清理已标记过期的非置顶经验条目' });
        }
      }
      const byId = new Map(candidates.map((c) => [c.id, c]));
      const involved = [...new Set([...toDelete, ...keepUpdates.keys(), ...actions.flatMap((a) => [...(a.keepId ? [a.keepId] : []), ...a.removeIds])])].sort();
      const planToken = crypto.createHash('sha256').update(JSON.stringify({
        normDir, scope: params.scope ?? null, seatHandle: params.seatHandle ?? null, minAgeMs, protectedPinnedCount,
        actions, updates: [...keepUpdates], deletes: [...toDelete],
        state: involved.map((id) => { const e = byId.get(id); return e ? [id, e.updatedAt, snapOf(e)] : [id]; }),
      })).digest('hex').slice(0, 32);
      if (!dryRun && params.expectedPlanToken !== undefined && params.expectedPlanToken !== planToken)
        throw new KernelError('conflict', '整理预览已过期（期间经验库已发生变化），已中止执行，请刷新预览后重新确认');
      if (!dryRun && (toDelete.size > 0 || keepUpdates.size > 0)) {
        for (const [id, upd] of keepUpdates) this.deps.store.experience.update(id, upd, now);
        for (const id of toDelete) this.deps.store.experience.delete(id);
        this.deps.store.experience.bumpMirrorDirtyGen(normDir);
        mutated = true;
      }
      return { projectDir: normDir, dryRun, mergedCount, prunedExpiredCount, protectedPinnedCount, actions, planToken };
    });
    if (mutated) { this.emitUpdated(normDir, 'cleanup'); this.trySyncMirror(normDir); }
    return result;
  }

  exportToWorkspace(params: ExperienceExportParams): ExperienceExportResult {
    if (!params?.projectDir?.trim()) throw new KernelError('bad_request', 'projectDir is required');
    const normDir = normalizeProjectDir(params.projectDir);
    return exportWorkspaceExperience(normDir, params.targetSubdir, this.deps.store.experience.listAllInWorkspace(normDir));
  }

  mcpSearch(taskId: TaskId, seat: Seat, args: Record<string, unknown>) {
    const task = this.deps.store.getTask(taskId);
    if (!task) throw new KernelError('not_found', `task ${taskId} not found`);
    if (!task.projectDir) return { entries: [], note: '当前为纯单聊任务（未绑定工作区目录），无项目经验可检索。' };
    const normDir = normalizeProjectDir(task.projectDir);
    this.reconcilePendingMirrors(normDir);
    const scopeArg = typeof args.scope === 'string' ? args.scope : 'all';
    const category = typeof args.category === 'string' && args.category ? checkEnum(args.category, CATEGORIES, '经验分类') : undefined;
    const status = args.includeExpired ? 'all' as const : 'active' as const;
    const query = typeof args.query === 'string' ? args.query : '';
    const limit = typeof args.limit === 'number' ? Math.min(Math.max(Math.trunc(args.limit), 1), 50) : 20;
    const targetHandle = seat.role === 'lead' && typeof args.seatHandle === 'string' && args.seatHandle.trim() ? args.seatHandle.trim() : seat.handle;
    const listScope = (scope: ExperienceScope, seatHandle?: string) => this.deps.store.experience.list({ projectDir: normDir, scope, seatHandle, status, category, query, limit });
    const results = scopeArg === 'shared' ? listScope('shared') : scopeArg === 'seat' ? listScope('seat', targetHandle)
      : [...listScope('shared'), ...listScope('seat', targetHandle)].sort((a, b) => (a.pinned !== b.pinned ? (a.pinned ? -1 : 1) : b.updatedAt - a.updatedAt)).slice(0, limit);
    return { entries: results.map(({ id, scope, seatHandle, category: cat, title, paths, status: st, pinned, hitCount, updatedAt }) => ({ id, scope, seatHandle, category: cat, title, paths, status: st, pinned, hitCount, updatedAt })) };
  }

  mcpGet(taskId: TaskId, seat: Seat, args: Record<string, unknown>): { entries: ExperienceEntry[]; note?: string } {
    const task = this.deps.store.getTask(taskId);
    if (!task) throw new KernelError('not_found', `task ${taskId} not found`);
    if (!task.projectDir) return { entries: [], note: '当前为纯单聊任务（未绑定工作区目录），无项目经验可读取。' };
    const ids = (Array.isArray(args.ids) ? args.ids : []).filter((x): x is ExperienceId => typeof x === 'string' && x.trim().length > 0).slice(0, 10);
    if (ids.length === 0) throw new KernelError('bad_request', 'ids 至少需要包含 1 个经验编号');
    const normDir = normalizeProjectDir(task.projectDir);
    const visible = this.deps.store.experience.getMany(ids).filter((e) => e.projectDir === normDir && (seat.role === 'lead' || e.scope === 'shared' || e.seatHandle === seat.handle));
    if (visible.length === 0) return { entries: [] };
    this.deps.store.experience.incrementHits(visible.map((e) => e.id));
    return { entries: this.deps.store.experience.getMany(visible.map((e) => e.id)) };
  }

  mcpRecord(taskId: TaskId, seat: Seat, args: Record<string, unknown>): {
    ok: boolean; duplicate?: boolean; entry?: ExperienceEntry; existing?: Pick<ExperienceEntry, 'id' | 'title' | 'category' | 'detail' | 'paths'>;
    boardSeq?: BoardSeq; mirrorWarning?: string; message?: string;
  } {
    const { store } = this.deps, task = store.getTask(taskId);
    if (!task) throw new KernelError('not_found', `task ${taskId} not found`);
    if (!task.projectDir) return { ok: false, message: '当前为纯单聊任务（未绑定工作区目录），跳过项目经验沉淀。' };
    const action = args.action;
    if (action !== 'create' && action !== 'update' && action !== 'expire') throw new KernelError('bad_request', `无效的 action：${String(action)}（允许：create / update / expire）`);
    const normDir = normalizeProjectDir(task.projectDir), { key: rateKey, used } = this.assertTurnQuota(taskId, seat.id), now = this.deps.now();
    const dupResp = (d: ExperienceEntry, msg: string) => {
      this.reconcilePendingMirrors(normDir);
      return { ok: false, duplicate: true, existing: { id: d.id, title: d.title, category: d.category, detail: d.detail, paths: d.paths }, message: msg };
    };
    const commit = (entry: ExperienceEntry, boardEv: BoardEvent, reason: 'created' | 'updated' | 'expired') => {
      this.bumpTurnWrite(rateKey, used + 1);
      this.deps.emit('board/appended', { event: boardEv });
      this.emitUpdated(normDir, reason, entry);
      const mirrorWarning = this.trySyncMirror(normDir, taskId);
      return { ok: true, entry, boardSeq: boardEv.seq, ...(mirrorWarning ? { mirrorWarning } : {}) };
    };

    if (action === 'create') {
      const scope = args.scope === undefined ? 'seat' : checkEnum(args.scope, SCOPES, '经验作用域');
      if (scope === 'shared' && seat.role !== 'lead') throw new KernelError('bad_request', '普通成员无权直接写入工作区公共经验，请沉淀为本岗位经验（scope="seat"），由主控或用户提升');
      const seatHandle = scope === 'shared' ? null : seat.handle;
      const title = checkText(args.title, EXPERIENCE_LIMITS.TITLE_MAX_LEN, '经验标题', true);
      const detail = checkText(args.detail, EXPERIENCE_LIMITS.DETAIL_MAX_LEN, '经验详细说明', false);
      const category = checkEnum(args.category, CATEGORIES, '经验分类'), paths = sanitizePaths(args.paths);
      const txRes = store.tx(() => {
        const dup = store.experience.listAllInScope({ projectDir: normDir, scope, seatHandle, status: 'active' }).find((e) => isSimilarTitle(e.title, title));
        if (dup) return { kind: 'dup' as const, dup };
        const entry = store.experience.insert({
          id: newId('exp') as ExperienceId, projectDir: normDir, scope, seatHandle, category, title, detail, paths, status: 'active', pinned: false,
          sourceTaskId: taskId, sourceSeatHandle: seat.handle, sourceModelId: seat.model.modelId, sourceBackend: seat.model.backend, hitCount: 0, createdAt: now, updatedAt: now,
        });
        const boardEv = this.appendSystemNotice(taskId, seat, 'created', entry, null, 0, store.experience.getVersion(entry.id), now);
        store.experience.bumpMirrorDirtyGen(normDir);
        return { kind: 'ok' as const, entry, boardEv };
      });
      return txRes.kind === 'dup'
        ? dupResp(txRes.dup, `已存在高度相似的经验条目 [${txRes.dup.id}]「${txRes.dup.title}」，请使用 action="update" 并传入 entryId="${txRes.dup.id}" 修订原条目，避免重复堆叠。`)
        : commit(txRes.entry, txRes.boardEv, 'created');
    }

    const entryId = typeof args.entryId === 'string' ? (args.entryId.trim() as ExperienceId) : ('' as ExperienceId);
    if (!entryId) throw new KernelError('bad_request', `${action} 操作必须提供 entryId`);
    const patch: Partial<Pick<ExperienceEntry, 'category' | 'title' | 'detail' | 'paths' | 'status'>> = {};
    if (action === 'update') {
      if (args.category !== undefined) patch.category = checkEnum(args.category, CATEGORIES, '经验分类');
      if (args.title !== undefined) patch.title = checkText(args.title, EXPERIENCE_LIMITS.TITLE_MAX_LEN, '经验标题', true);
      if (args.detail !== undefined) patch.detail = checkText(args.detail, EXPERIENCE_LIMITS.DETAIL_MAX_LEN, '经验详细说明', false);
      if (args.paths !== undefined) patch.paths = sanitizePaths(args.paths);
      if (Object.keys(patch).length === 0) throw new KernelError('bad_request', 'update 操作至少需要提供 title / detail / category / paths 之一');
    } else patch.status = 'expired';
    const txRes = store.tx(() => {
      const existing = store.experience.get(entryId);
      if (!existing || existing.projectDir !== normDir) throw new KernelError('not_found', `当前工作区中未找到经验条目：${entryId}`);
      if (!(existing.scope === 'shared' ? seat.role === 'lead' : existing.seatHandle === seat.handle))
        throw new KernelError('bad_request', seat.role === 'lead' ? '主控只能通过 experience_record 维护工作区公共经验或主控自身经验；如需将其他岗位经验升级共享请使用 experience_promote' : '普通成员只能修订或失效本岗位经验，无权修改工作区公共经验或其他岗位经验');
      if (action === 'update' && patch.title !== undefined && existing.status === 'active') {
        const dup = store.experience.listAllInScope({ projectDir: normDir, scope: existing.scope, seatHandle: existing.seatHandle, status: 'active' }).find((e) => e.id !== entryId && isSimilarTitle(e.title, patch.title!));
        if (dup) return { kind: 'dup' as const, dup };
      }
      const beforeVersion = store.experience.getVersion(entryId);
      const updated = store.experience.update(entryId, patch, now)!;
      const boardEv = this.appendSystemNotice(taskId, seat, action === 'expire' ? 'expired' : 'updated', updated, snapOf(existing), beforeVersion, store.experience.getVersion(entryId), now);
      store.experience.bumpMirrorDirtyGen(normDir);
      return { kind: 'ok' as const, entry: updated, boardEv };
    });
    return txRes.kind === 'dup'
      ? dupResp(txRes.dup, `目标标题与已有经验条目 [${txRes.dup.id}]「${txRes.dup.title}」高度相似，请避免产生重复标题。`)
      : commit(txRes.entry, txRes.boardEv, action === 'expire' ? 'expired' : 'updated');
  }

  mcpPromote(taskId: TaskId, seat: Seat, args: Record<string, unknown>): { ok: true; entry: ExperienceEntry; mirrorWarning?: string } {
    if (seat.role !== 'lead') throw new KernelError('bad_request', 'forbidden: lead role required');
    const task = this.deps.store.getTask(taskId);
    if (!task) throw new KernelError('not_found', `task ${taskId} not found`);
    if (!task.projectDir) throw new KernelError('bad_request', '当前为纯单聊任务，不支持提升工作区公共经验');
    const entryId = typeof args.entryId === 'string' ? (args.entryId.trim() as ExperienceId) : ('' as ExperienceId);
    if (!entryId) throw new KernelError('bad_request', '请提供要提升的 entryId');
    const { key: rateKey, used } = this.assertTurnQuota(taskId, seat.id), normDir = normalizeProjectDir(task.projectDir);
    const { promoted, changed } = this.deps.store.tx(() => {
      const existing = this.deps.store.experience.get(entryId);
      if (!existing || existing.projectDir !== normDir) throw new KernelError('not_found', `当前工作区中未找到经验条目：${entryId}`);
      if (existing.scope === 'shared') return { promoted: existing, changed: false };
      const next = this.deps.store.experience.update(entryId, { scope: 'shared', seatHandle: null }, this.deps.now())!;
      this.deps.store.experience.bumpMirrorDirtyGen(normDir);
      return { promoted: next, changed: true };
    });
    if (!changed) return { ok: true, entry: promoted };
    this.bumpTurnWrite(rateKey, used + 1);
    this.emitUpdated(normDir, 'promoted', promoted);
    const mirrorWarning = this.trySyncMirror(normDir, taskId);
    return { ok: true, entry: promoted, ...(mirrorWarning ? { mirrorWarning } : {}) };
  }

  private appendSystemNotice(taskId: TaskId, actor: Seat, action: 'created' | 'updated' | 'expired', entry: ExperienceEntry, before: ExperienceSnapshot | null, beforeVersion: number, afterVersion: number, now: number): BoardEvent {
    const scopeLabel = entry.scope === 'shared' ? '工作区公共经验' : '岗位经验';
    const verb = action === 'created' ? '沉淀了 1 条' : action === 'updated' ? '修订了 1 条' : '标记过期了 1 条';
    const ev = this.deps.store.appendEvent({
      taskId, kind: 'system', from: { kind: 'kernel' }, body: `@${actor.handle} ${verb}${scopeLabel}：${entry.title}`, createdAt: now,
      payload: { type: 'experience_recorded', action, entryId: entry.id, projectDir: entry.projectDir, scope: entry.scope, seatHandle: entry.seatHandle, category: entry.category, title: entry.title, undone: false, actorSeatId: actor.id, actorHandle: actor.handle } satisfies ExperienceSystemEventPayload,
    });
    this.deps.store.experience.insertUndoLog({ taskId, seq: ev.seq, entryId: entry.id, projectDir: entry.projectDir, actorHandle: actor.handle, action, before, after: snapOf(entry), beforeVersion, afterVersion, createdAt: now });
    return ev;
  }
}
