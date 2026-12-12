import {
  EXPERIENCE_LIMITS,
  type AbsPath,
  type BoardRecord,
  type BoardSeq,
  type ExperienceEntry,
  type ExperienceId,
  type MemberId,
  type ExperienceScope,
  type ExperienceSnapshot,
  type ExperienceSystemEventPayload,
  type Seat,
  type SeatId,
  type TaskId,
} from '@swarmide/shared';
import { KernelError } from '../errors';
import type { McpArgs } from '../mcp/schemas';
import { newId } from '../util/ids';
import { requireTask } from '../util/lookups';
import type { ExperienceServiceDeps } from './ports';
import { isSimilarTitle } from './similarity';
import { CATEGORIES, checkEnum, checkText, sanitizePaths, snapOf, validateExperiencePatch } from './validation';
import { resolveExperienceWorkspace, type ExperienceWorkspace } from './workspace';

export class ExperienceMcpHandlers {
  private readonly turnWrites = new Map<string, number>();

  constructor(
    private readonly deps: ExperienceServiceDeps,
    private readonly workspace: ExperienceWorkspace,
  ) {}

  private assertTurnQuota(taskId: TaskId, seatId: SeatId, kind: 'write' | 'lead_update' = 'write'): { key: string; used: number } {
    const limit = kind === 'lead_update' ? EXPERIENCE_LIMITS.LEAD_MAX_UPDATES_PER_TURN : EXPERIENCE_LIMITS.MAX_WRITES_PER_TURN;
    const key = `${taskId}:${seatId}:${this.deps.getActiveTurnKey(seatId) ?? 'standalone'}:${kind}`;
    const used = this.turnWrites.get(key) ?? 0;
    if (used >= limit)
      throw new KernelError(
        'conflict',
        `本回合经验${kind === 'lead_update' ? '修订' : '写入'}已达上限（${limit} 条），请合并精炼或下一回合再记录`,
      );
    return { key, used };
  }

  private bumpTurnWrite(key: string, next: number): void {
    if (this.turnWrites.size >= 1000 && !this.turnWrites.has(key)) {
      const k = this.turnWrites.keys().next().value;
      if (k !== undefined) this.turnWrites.delete(k);
    }
    this.turnWrites.set(key, next);
  }

  async mcpSearch(taskId: TaskId, seat: Seat, args: McpArgs<'experience_search'>) {
    const task = requireTask(this.deps.store, taskId);
    if (!task.projectDir) return { entries: [], note: '当前为纯单聊任务（未绑定工作区目录），无项目经验可检索。' };
    const { normDir, repoKey } = await resolveExperienceWorkspace(task.projectDir);
    await this.workspace.reconcilePendingMirrors(normDir);
    const { scope: scopeArg = 'all', category, query = '', limit = 20, offset = 0 } = args;
    const status = args.includeExpired ? ('all' as const) : ('active' as const);
    const sourceTaskId = args.currentTaskOnly === true ? taskId : args.sourceTaskId || undefined;
    const rawHandle = (seat.role === 'lead' && args.seatHandle?.trim()) || undefined;
    const allSeats = seat.role === 'lead' && rawHandle === '*';
    const explicitHandle = allSeats ? undefined : rawHandle;
    const identity = explicitHandle
      ? { seatHandle: explicitHandle }
      : seat.memberId
        ? { memberId: seat.memberId }
        : { memberId: null, seatHandle: seat.handle };
    const compact = (list: readonly ExperienceEntry[]) =>
      list.map(
        ({ id, scope, seatHandle, category: cat, title, paths, status: st, pinned, hitCount, sourceTaskId: srcTaskId, updatedAt }) => ({
          id,
          scope,
          seatHandle,
          category: cat,
          title,
          paths,
          status: st,
          pinned,
          hitCount,
          sourceTaskId: srcTaskId,
          updatedAt,
        }),
      );
    const listPage = (
      scope?: ExperienceScope,
      owner?: { seatHandle?: string; memberId?: MemberId | null },
      pageLimit = limit,
      pageOffset = offset,
    ) =>
      this.deps.store.experience.listPage({
        projectDir: normDir,
        repoKey,
        scope,
        ...owner,
        status,
        excludePending: true,
        category,
        sourceTaskId,
        query,
        limit: pageLimit,
        offset: pageOffset,
      });
    if (seat.role !== 'lead' && !seat.memberId) {
      if (scopeArg === 'seat')
        return { entries: [], totalCount: 0, hasMore: false, note: '临时成员不读写按名称绑定的成员私有经验，仅可检索工作区公共经验。' };
      const page = listPage('shared');
      return { entries: compact(page.entries), totalCount: page.totalCount, hasMore: page.hasMore };
    }
    if ((seat.role === 'lead' && (allSeats || (sourceTaskId && !explicitHandle))) || scopeArg === 'shared' || scopeArg === 'seat') {
      const targetScope = scopeArg === 'all' ? undefined : scopeArg;
      const targetOwner =
        targetScope === 'shared' || (seat.role === 'lead' && (allSeats || (sourceTaskId && !explicitHandle))) ? undefined : identity;
      const page = listPage(targetScope, targetOwner);
      return { entries: compact(page.entries), totalCount: page.totalCount, hasMore: page.hasMore };
    }
    const need = Math.min(limit + offset, 500);
    const shared = listPage('shared', undefined, need, 0);
    const own = listPage('seat', identity, need, 0);
    const merged = [...shared.entries, ...own.entries].sort((a, b) =>
      a.pinned !== b.pinned ? (a.pinned ? -1 : 1) : b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.id.localeCompare(b.id),
    );
    const totalCount = shared.totalCount + own.totalCount;
    const entries = merged.slice(offset, offset + limit);
    return { entries: compact(entries), totalCount, hasMore: offset + entries.length < totalCount };
  }

  async mcpGet(taskId: TaskId, seat: Seat, args: McpArgs<'experience_get'>): Promise<{ entries: ExperienceEntry[]; note?: string }> {
    const task = requireTask(this.deps.store, taskId);
    if (!task.projectDir) return { entries: [], note: '当前为纯单聊任务（未绑定工作区目录），无项目经验可读取。' };
    const ids = args.ids.filter((id) => id.trim().length > 0);
    if (ids.length === 0) throw new KernelError('bad_request', 'ids 至少需要包含 1 个经验编号');
    const { normDir, repoKey } = await resolveExperienceWorkspace(task.projectDir);
    const visible = this.deps.store.experience
      .getMany(ids)
      .filter(
        (e) =>
          e.status !== 'pending' &&
          this.workspace.entryBelongsToWorkspace(e, normDir, repoKey) &&
          (seat.role === 'lead' || e.scope === 'shared' || (seat.memberId != null && e.memberId === seat.memberId)),
      );
    if (visible.length === 0) return { entries: [] };
    this.deps.store.experience.incrementHits(visible.map((e) => e.id));
    return { entries: this.deps.store.experience.getMany(visible.map((e) => e.id)) };
  }

  private resolveSeatOwner(
    taskId: TaskId,
    normDir: AbsPath,
    actor: Seat,
    rawHandle: string,
  ): { seatHandle: string; memberId: MemberId | null } {
    const handle = rawHandle.trim();
    if (!handle) throw new KernelError('bad_request', '成员经验必须提供有效的 seatHandle');
    if (handle === actor.handle) return { seatHandle: actor.handle, memberId: actor.memberId ?? null };
    const { store } = this.deps;
    const activeSeat = store.tasks.seatByHandle(taskId, handle);
    if (activeSeat) {
      if (activeSeat.role !== 'lead' && !activeSeat.memberId) {
        throw new KernelError('bad_request', `临时成员 @${activeSeat.handle} 不支持绑定成员私有经验`);
      }
      return { seatHandle: activeSeat.handle, memberId: activeSeat.memberId ?? null };
    }
    const member = store.tasks.workspaceMembers(normDir).find((m) => m.handle === handle);
    if (member) return { seatHandle: member.handle, memberId: member.id };
    throw new KernelError('not_found', `未在当前任务或工作区花名册中找到成员：@${handle}`);
  }

  async mcpRecord(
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
    const { store } = this.deps,
      task = requireTask(store, taskId);
    if (!task.projectDir) return { ok: false, message: '当前为纯单聊任务（未绑定工作区目录），跳过项目经验沉淀。' };
    if (seat.role !== 'lead' && !seat.memberId) {
      throw new KernelError('bad_request', '临时成员禁止写入或修改成员私有经验；如有跨任务可复用发现，请在汇报中告知主控沉淀为公共经验。');
    }
    const action = args.action;
    const { normDir, repoKey } = await resolveExperienceWorkspace(task.projectDir);
    const quota =
      action === 'expire'
        ? null
        : this.assertTurnQuota(taskId, seat.id, action === 'update' && seat.role === 'lead' ? 'lead_update' : 'write');
    const now = this.deps.now();
    const dupResp = async (d: ExperienceEntry, msg: string) => {
      await this.workspace.reconcilePendingMirrors(normDir);
      return {
        ok: false,
        duplicate: true,
        existing: { id: d.id, title: d.title, category: d.category, detail: d.detail, paths: d.paths },
        message: msg,
      };
    };
    const commit = async (entry: ExperienceEntry, boardEv: BoardRecord, reason: 'created' | 'updated' | 'expired', dirs: AbsPath[]) => {
      if (quota) this.bumpTurnWrite(quota.key, quota.used + 1);
      this.deps.emit('board/appended', { event: boardEv });
      const mirrorWarning = await this.workspace.publishChange(dirs, reason, entry, taskId);
      return { ok: true, entry, boardSeq: boardEv.seq, ...(mirrorWarning ? { mirrorWarning } : {}) };
    };

    if (action === 'create') {
      const scope = args.scope ?? 'seat';
      const rawHandle = args.seatHandle?.trim();
      if (args.seatHandle !== undefined && !rawHandle) throw new KernelError('bad_request', 'seatHandle 不能为空');
      if (scope === 'shared' && seat.role !== 'lead')
        throw new KernelError('bad_request', '普通成员无权直接写入工作区公共经验，请沉淀为本成员经验（scope="seat"），由主控或用户提升');
      if (scope === 'shared' && rawHandle !== undefined) throw new KernelError('bad_request', '工作区公共经验不能指定 seatHandle');
      if (seat.role !== 'lead' && rawHandle !== undefined && rawHandle !== seat.handle) {
        throw new KernelError('bad_request', '普通成员无权代其他成员写入经验');
      }
      const owner =
        scope === 'shared'
          ? { seatHandle: null, memberId: null }
          : rawHandle !== undefined
            ? this.resolveSeatOwner(taskId, normDir, seat, rawHandle)
            : { seatHandle: seat.handle, memberId: seat.memberId ?? null };
      const title = checkText(args.title, EXPERIENCE_LIMITS.TITLE_MAX_LEN, '经验标题', true);
      const detail = checkText(args.detail, EXPERIENCE_LIMITS.DETAIL_MAX_LEN, '经验详细说明', false);
      const category = checkEnum(args.category, CATEGORIES, '经验分类'),
        paths = sanitizePaths(args.paths);
      const pending = paths.length > 0;
      const txRes = store.tx(() => {
        const dup = store.experience
          .listAllInScope({
            projectDir: normDir,
            repoKey,
            scope,
            memberId: owner.memberId,
            ...(owner.memberId ? {} : { seatHandle: owner.seatHandle }),
            status: 'active',
          })
          .find((e) => isSimilarTitle(e.title, title));
        if (dup) return { kind: 'dup' as const, dup };
        const entry = store.experience.insert(
          {
            id: newId('exp') as ExperienceId,
            projectDir: normDir,
            scope,
            seatHandle: owner.seatHandle,
            memberId: owner.memberId,
            category,
            title,
            detail,
            paths,
            status: pending ? 'pending' : 'active',
            pinned: false,
            sourceTaskId: taskId,
            sourceSeatHandle: seat.handle,
            sourceModelId: seat.model.modelId,
            sourceBackend: seat.model.backend,
            hitCount: 0,
            createdAt: now,
            updatedAt: now,
          },
          repoKey,
        );
        const boardEv = this.appendSystemNotice(taskId, seat, 'created', entry, null, 0, store.experience.getVersion(entry.id), now);
        return { kind: 'ok' as const, entry, boardEv, dirs: pending ? [] : this.workspace.markAffectedDirsDirty(normDir, repoKey) };
      });
      if (txRes.kind === 'dup') {
        const next = txRes.dup.paths.length ? '请由维护者在工作区经验中修订。' : '请使用 action="update" 修订原条目。';
        return dupResp(txRes.dup, `已有相似经验「${txRes.dup.title}」。${next}`);
      }
      if (pending) {
        if (quota) this.bumpTurnWrite(quota.key, quota.used + 1);
        this.deps.emit('board/appended', { event: txRes.boardEv });
        this.workspace.emitUpdated(normDir, 'created', txRes.entry);
        return { ok: true, entry: txRes.entry, boardSeq: txRes.boardEv.seq, message: '目录经验已提交，待维护者确认后生效。' };
      }
      return commit(txRes.entry, txRes.boardEv, 'created', txRes.dirs);
    }

    const { entryId } = args;
    if (!entryId) throw new KernelError('bad_request', `${action} 操作必须提供 entryId`);
    const rawScope = action === 'update' ? args.scope : undefined;
    const rawHandle = action === 'update' ? args.seatHandle?.trim() : undefined;
    if (action === 'update' && args.seatHandle !== undefined && !rawHandle) throw new KernelError('bad_request', 'seatHandle 不能为空');
    if (action === 'update' && seat.role !== 'lead' && (rawScope !== undefined || rawHandle !== undefined)) {
      throw new KernelError('bad_request', '普通成员无权修改经验作用域或归属成员');
    }
    if (action === 'update' && rawScope === 'shared' && rawHandle !== undefined) {
      throw new KernelError('bad_request', '工作区公共经验不能指定 seatHandle');
    }
    const basePatch: Partial<
      Pick<ExperienceEntry, 'scope' | 'seatHandle' | 'memberId' | 'category' | 'title' | 'detail' | 'paths' | 'status' | 'pinned'>
    > = action === 'update' ? validateExperiencePatch(args, false) : { status: 'expired' as const };
    if (action === 'update' && Object.keys(basePatch).length === 0 && rawScope === undefined && rawHandle === undefined) {
      throw new KernelError('bad_request', 'update 操作至少需要提供 title / detail / category / paths / scope / seatHandle 之一');
    }
    const txRes = store.tx(() => {
      const existing = store.experience.get(entryId);
      if (!existing || !this.workspace.entryBelongsToWorkspace(existing, normDir, repoKey))
        throw new KernelError('not_found', `当前工作区中未找到经验条目：${entryId}`);
      if (seat.role !== 'lead' && (existing.scope !== 'seat' || existing.memberId !== seat.memberId))
        throw new KernelError('bad_request', '普通成员只能修订或失效本成员经验，无权修改工作区公共经验或其他成员经验');
      if (existing.status === 'pending' || existing.paths.length || basePatch.paths?.length)
        throw new KernelError('conflict', '目录经验由维护者在工作区经验中确认和修订');
      const patch = { ...basePatch };
      let targetScope = existing.scope;
      let targetMemberId: MemberId | null = existing.memberId ?? null;
      let targetSeatHandle: string | null = existing.seatHandle;
      if (action === 'update' && (rawScope !== undefined || rawHandle !== undefined)) {
        targetScope = rawScope ?? existing.scope;
        if (targetScope === 'shared') {
          if (rawHandle !== undefined) throw new KernelError('bad_request', '将公共经验移至成员名下时请同时传入 scope="seat"');
          targetMemberId = null;
          targetSeatHandle = null;
          patch.scope = 'shared';
          patch.memberId = null;
          patch.seatHandle = null;
        } else {
          if (rawHandle !== undefined) {
            const owner = this.resolveSeatOwner(taskId, normDir, seat, rawHandle);
            targetMemberId = owner.memberId;
            targetSeatHandle = owner.seatHandle;
          } else if (existing.scope === 'shared') {
            throw new KernelError('bad_request', '将公共经验下沉为成员经验时必须指定 seatHandle');
          }
          patch.scope = 'seat';
          patch.memberId = targetMemberId;
          patch.seatHandle = targetSeatHandle;
        }
      }
      const ownerChanged =
        targetScope !== existing.scope || targetMemberId !== (existing.memberId ?? null) || targetSeatHandle !== existing.seatHandle;
      if (action === 'update' && existing.status === 'active' && (patch.title !== undefined || ownerChanged)) {
        const nextTitle = patch.title ?? existing.title;
        const dup = store.experience
          .listAllInScope({
            projectDir: normDir,
            repoKey,
            scope: targetScope,
            memberId: targetMemberId,
            ...(targetMemberId ? {} : { seatHandle: targetSeatHandle }),
            status: 'active',
          })
          .find((e) => e.id !== entryId && isSimilarTitle(e.title, nextTitle));
        if (dup) return { kind: 'dup' as const, dup };
      }
      const existingRepoKey = store.experience.getRepoKey(entryId),
        beforeVersion = store.experience.getVersion(entryId);
      const updated = store.experience.update(entryId, patch, now)!;
      const boardEv = this.appendSystemNotice(
        taskId,
        seat,
        action === 'expire' ? 'expired' : 'updated',
        updated,
        snapOf(existing),
        beforeVersion,
        store.experience.getVersion(entryId),
        now,
      );
      return {
        kind: 'ok' as const,
        entry: updated,
        boardEv,
        dirs: this.workspace.markAffectedDirsDirty(normDir, repoKey, [existing.projectDir], [existingRepoKey]),
      };
    });
    return txRes.kind === 'dup'
      ? dupResp(txRes.dup, `目标标题与已有经验条目 [${txRes.dup.id}]「${txRes.dup.title}」高度相似，请避免产生重复标题。`)
      : commit(txRes.entry, txRes.boardEv, action === 'expire' ? 'expired' : 'updated', txRes.dirs);
  }

  async mcpPromote(
    taskId: TaskId,
    seat: Seat,
    args: McpArgs<'experience_promote'>,
  ): Promise<{ ok: true; entry: ExperienceEntry; mirrorWarning?: string }> {
    if (seat.role !== 'lead') throw new KernelError('bad_request', 'forbidden: lead role required');
    const task = requireTask(this.deps.store, taskId);
    if (!task.projectDir) throw new KernelError('bad_request', '当前为纯单聊任务，不支持提升工作区公共经验');
    const { entryId } = args;
    if (!entryId) throw new KernelError('bad_request', '请提供要提升的 entryId');
    const { key: rateKey, used } = this.assertTurnQuota(taskId, seat.id),
      { normDir, repoKey } = await resolveExperienceWorkspace(task.projectDir);
    const { promoted, changed, dirs } = this.deps.store.tx(() => {
      const existing = this.deps.store.experience.get(entryId);
      if (!existing || !this.workspace.entryBelongsToWorkspace(existing, normDir, repoKey))
        throw new KernelError('not_found', `当前工作区中未找到经验条目：${entryId}`);
      if (existing.status === 'pending' || existing.paths.length)
        throw new KernelError('conflict', '目录经验由维护者在工作区经验中确认和提升');
      if (existing.scope === 'shared') return { promoted: existing, changed: false, dirs: [] as AbsPath[] };
      const existingRepoKey = this.deps.store.experience.getRepoKey(entryId);
      const next = this.deps.store.experience.update(entryId, { scope: 'shared', seatHandle: null }, this.deps.now())!;
      return {
        promoted: next,
        changed: true,
        dirs: this.workspace.markAffectedDirsDirty(normDir, repoKey, [existing.projectDir], [existingRepoKey]),
      };
    });
    if (!changed) return { ok: true, entry: promoted };
    this.bumpTurnWrite(rateKey, used + 1);
    const mirrorWarning = await this.workspace.publishChange(dirs, 'promoted', promoted, taskId);
    return { ok: true, entry: promoted, ...(mirrorWarning ? { mirrorWarning } : {}) };
  }

  private appendSystemNotice(
    taskId: TaskId,
    actor: Seat,
    action: 'created' | 'updated' | 'expired',
    entry: ExperienceEntry,
    before: ExperienceSnapshot | null,
    beforeVersion: number,
    afterVersion: number,
    now: number,
  ): BoardRecord {
    const scopeLabel = entry.scope === 'shared' ? '工作区公共经验' : '成员经验';
    const verb =
      entry.status === 'pending'
        ? '提交了 1 条待确认的'
        : action === 'created'
          ? '沉淀了 1 条'
          : action === 'updated'
            ? '修订了 1 条'
            : '标记过期了 1 条';
    const ev = this.deps.store.board.appendEvent({
      taskId,
      kind: 'system',
      from: { kind: 'kernel' },
      body: `@${actor.handle} ${verb}${scopeLabel}：${entry.title}`,
      createdAt: now,
      payload: {
        type: 'experience_recorded',
        action,
        entryId: entry.id,
        memberId: entry.memberId ?? null,
        projectDir: entry.projectDir,
        scope: entry.scope,
        seatHandle: entry.seatHandle,
        category: entry.category,
        title: entry.title,
        ...(entry.status === 'pending' ? { pendingApproval: true } : {}),
        undone: false,
        actorSeatId: actor.id,
        actorHandle: actor.handle,
      } satisfies ExperienceSystemEventPayload,
    });
    this.deps.store.experience.insertUndoLog({
      taskId,
      seq: ev.seq,
      entryId: entry.id,
      projectDir: entry.projectDir,
      actorHandle: actor.handle,
      action,
      before,
      after: snapOf(entry),
      beforeVersion,
      afterVersion,
      createdAt: now,
    });
    return ev;
  }
}
