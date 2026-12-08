import type { StoredRosterChangeGate, RosterChangeSeatFingerprint } from '../../util/roster-gate';
import type {
  AbsPath, BoardRecord, BoardSeq, EngineSessionId, ModelRef, RosterChangeAppliedItem,
  RosterChangePlanItem, Seat, SeatId, SeatRevisedItem, SeatRevisedPayload, Task, TaskId,
} from '@swarmide/shared';
import type { Store } from '../../db/store';
import { supersededGatePayload, type OrchestratorContext } from '../context';
import { applyCharterPatch, charterPromptChanged, clampRosterPermission, modelsEqual } from './roster-change';
import { resolveCheckTargets, type RosterServiceDeps, type RosterState } from './roster-shared';
import type { WorkspaceRosterSyncPort } from './workspace-roster-sync';

export interface RosterChangePlan {
  rationale: string;
  items: RosterChangePlanItem[];
  fingerprints: RosterChangeSeatFingerprint[];
  seatIds: SeatId[];
  lockHandles: string[];
}

export interface RosterChangeOpsPort {
  seatBusyReason(seat: Seat): string | null;
  outstandingWorkReason(taskId: TaskId, seatId: SeatId): string | null;
  markDismissedInTx(taskId: TaskId, seatId: SeatId, now: number, statusReason?: string, suppressRosterRefill?: boolean): SeatId[];
}

export interface RosterChangeExecutorDeps {
  readonly ctx: OrchestratorContext;
  readonly deps: RosterServiceDeps;
  readonly state: RosterState;
  readonly workspaceSync: WorkspaceRosterSyncPort;
  readonly seatOps: RosterChangeOpsPort;
}

export interface RetireCleanupTask {
  seat: Seat;
  oldSessionId: EngineSessionId | null;
  worktreePath: AbsPath | null;
  discardUnmergedWork: boolean;
}

export interface AppliedExecution {
  applied: RosterChangeAppliedItem[];
  emittedSeats: Map<string, { taskId: TaskId; seatId: SeatId }>;
  emittedTasks: Set<TaskId>;
  appendedEvents: Array<{ taskId: TaskId; seq: BoardSeq }>;
  supersededOtherGates: BoardSeq[];
  experienceMerges: Array<{ dirs: AbsPath[]; sourceHandle: string; targetHandle: string }>;
  modelChangedSeats: Array<{ seatId: SeatId; model: ModelRef }>;
  sessionsToClosePostCommit: Array<{ taskId: TaskId; seatId: SeatId; sessionId: EngineSessionId }>;
  retireCleanupTasks: RetireCleanupTask[];
  seatsToRevoke: Set<SeatId>;
  auditEv: BoardRecord;
  receiptSeq: BoardSeq | null;
}

function transferSeatChecks(
  store: Store,
  taskId: TaskId,
  fromSeat: Seat,
  targetSeatId: SeatId,
  touchSeat: (tid: TaskId, sid: SeatId) => void,
): void {
  const incomingCheckers = store.tasks.checkersOf(taskId, fromSeat.id).filter((cid) => cid !== targetSeatId);
  for (const cid of incomingCheckers) {
    store.tasks.addChecks(taskId, cid, [targetSeatId]);
    touchSeat(taskId, cid);
  }
  const outgoingAuthors = fromSeat.checks.filter((aid) => aid !== targetSeatId);
  if (outgoingAuthors.length > 0) {
    store.tasks.addChecks(taskId, targetSeatId, outgoingAuthors);
    touchSeat(taskId, targetSeatId);
  }
}

function queueSeatRetireCleanup(
  store: Store,
  seat: Seat,
  discardUnmergedWork: boolean,
  now: number,
  out: RetireCleanupTask[],
): void {
  const wt = store.runtime.worktree(seat.taskId, seat.id);
  if (wt && wt.state !== 'removed') {
    store.runtime.upsertPendingWorktreeCleanup({
      worktreePath: wt.path, taskId: seat.taskId, seatId: seat.id, repoRoot: wt.repoRoot,
      branch: wt.branch, discardUnmergedWork, createdAt: now,
    });
  }
  out.push({
    seat,
    oldSessionId: seat.currentSessionId,
    worktreePath: wt && wt.state !== 'removed' ? wt.path : null,
    discardUnmergedWork,
  });
}

/** Step 3 (apply): Single atomic SQLite transaction committing all DB mutations, audit event, and gate resolution. */
export function applyRosterChangeInTx(
  exec: RosterChangeExecutorDeps,
  params: {
    taskId: TaskId;
    liveTask: Task;
    gateSeq: BoardSeq | null;
    gp: StoredRosterChangeGate | null;
    plan: RosterChangePlan;
    patchItems: readonly RosterChangePlanItem[];
    dismissItems: readonly RosterChangePlanItem[];
    copiesBySourceSeat: ReadonlyMap<SeatId, Seat[]>;
    preResolvedRepoKey: string | null;
    actor: 'user' | 'lead';
    actorLabel: string;
    runningSeatIds: ReadonlySet<SeatId>;
    now: number;
  },
): AppliedExecution {
  const { store } = exec.ctx;
  const { taskId, liveTask, gateSeq, gp, plan, patchItems, dismissItems, copiesBySourceSeat, preResolvedRepoKey, actor, actorLabel, runningSeatIds, now } = params;
  const applied: RosterChangeAppliedItem[] = [];
  const revisedItems: SeatRevisedItem[] = [];
  const emittedSeats = new Map<string, { taskId: TaskId; seatId: SeatId }>();
  const emittedTasks = new Set<TaskId>([taskId]);
  const appendedEvents: Array<{ taskId: TaskId; seq: BoardSeq }> = [];
  const supersededOtherGates: BoardSeq[] = [];
  const experienceMerges: Array<{ dirs: AbsPath[]; sourceHandle: string; targetHandle: string }> = [];
  const modelChangedSeats: Array<{ seatId: SeatId; model: ModelRef }> = [];
  const sessionsToClosePostCommit: Array<{ taskId: TaskId; seatId: SeatId; sessionId: EngineSessionId }> = [];
  const retireCleanupTasks: RetireCleanupTask[] = [];
  const seatsToRevoke = new Set<SeatId>();
  let totalMigrated = 0;
  let totalDeduplicated = 0;
  let auditEv!: BoardRecord;
  let receiptSeq: BoardSeq | null = null;
  const touchSeat = (tid: TaskId, sid: SeatId) => { emittedSeats.set(`${tid}:${sid}`, { taskId: tid, seatId: sid }); emittedTasks.add(tid); };
  const promotingIds = new Set(patchItems.filter((item) => item.patch?.ephemeral === false).map((item) => item.seatId));

  store.tx(() => {
    const targetIdSet = new Set(plan.seatIds);
    for (const otherGate of store.gates.pendingGates(taskId, ['roster_change'])) {
      if (otherGate.seq === gateSeq) continue;
      const ogp = otherGate.payload as StoredRosterChangeGate;
      if (ogp.seatIds.some((id) => targetIdSet.has(id))) {
        store.gates.updatePayload(taskId, otherGate.seq, supersededGatePayload(ogp as unknown as Record<string, unknown> & { type: string }, '同成员变更已应用，旧提议已自动作废。', now));
        supersededOtherGates.push(otherGate.seq);
      }
    }

    // Phase 1: Patches & promotions
    for (const item of patchItems) {
      const cur = store.tasks.getSeat(taskId, item.seatId)!;
      const patch = item.patch!;
      const promoting = patch.ephemeral === false && Boolean(cur.ephemeral);
      const nextCharter = applyCharterPatch(cur.charter, patch.charter);
      const nextPermission = patch.permission !== undefined ? clampRosterPermission(patch.permission, cur.access) : cur.permission;
      const nextModel = patch.model ?? cur.model;
      const modelChanged = Boolean(patch.model && !modelsEqual(cur.model, nextModel));
      if (modelChanged || patch.charter?.responsibility !== undefined)
        store.tasks.switchModelSegment({ ...cur, model: nextModel, charter: nextCharter }, now);
      if (modelChanged) {
        modelChangedSeats.push({ seatId: cur.id, model: nextModel });
      }

      const isRunning = runningSeatIds.has(cur.id);
      const charterChanged = Boolean(patch.charter && charterPromptChanged(cur.charter, nextCharter));
      const hadSessionHistory = Boolean(cur.currentSessionId || store.runtime.sessionsOfSeat(taskId, cur.id).length > 0);
      const invalidateSession = Boolean(!isRunning && (patch.charter || patch.permission || patch.model) && cur.currentSessionId);
      store.tasks.updateSeat(taskId, cur.id, {
        charter: nextCharter,
        permission: nextPermission,
        ...(modelChanged ? { model: nextModel } : {}),
        ...(promoting ? { ephemeral: false } : {}),
        ...(invalidateSession ? { currentSessionId: null } : {}),
      });
      if (invalidateSession) {
        sessionsToClosePostCommit.push({ taskId: cur.taskId, seatId: cur.id, sessionId: cur.currentSessionId! });
      }
      if (charterChanged && hadSessionHistory) {
        const resetEv = store.board.appendEvent({
          taskId, kind: 'system', from: { kind: 'kernel' },
          body: isRunning
            ? `成员 @${cur.handle} 的职责范围已修订；当前回合结束后，下次唤醒将重建会话以生效新系统提示。`
            : `成员 @${cur.handle} 的职责范围已修订，已重置其会话上下文以便下次唤醒立即生效新系统提示。`,
          payload: { type: 'context_reset', seatId: cur.id, requestedBy: actor, previousSessionId: cur.currentSessionId },
          createdAt: now,
        });
        appendedEvents.push({ taskId, seq: resetEv.seq });
      }
      touchSeat(taskId, cur.id);

      const liveSeats = store.tasks.listSeats(taskId).filter((s) => s.lifecycle !== 'dismissed');
      const liveById = new Map(liveSeats.map((s) => [s.id, s]));
      const liveIdByHandle = new Map(liveSeats.map((s) => [s.handle, s.id]));
      let wmChecksFromPatch: string[] | undefined;
      if (patch.checks !== undefined) {
        const targetIds = Array.isArray(patch.checkSeatIds)
          ? [...new Set(patch.checkSeatIds.filter((id) => id !== cur.id && liveById.has(id)))]
          : resolveCheckTargets(patch.checks, liveIdByHandle, cur.id);
        store.tasks.setChecks(taskId, cur.id, targetIds);
        wmChecksFromPatch = targetIds
          .map((id) => liveById.get(id))
          .filter((s): s is Seat => Boolean(s && s.handle !== cur.handle && (store.tasks.workspaceMember(s.memberId) || promotingIds.has(s.id))))
          .map((s) => s.handle);
      }

      const wsSync = exec.workspaceSync.syncPatchedMemberInTx({
        liveTask, cur, patch, promoting, nextCharter, nextPermission, nextModel, liveById,
        wmChecksFromPatch, changesSummary: item.changesSummary, now, repoKey: preResolvedRepoKey, touchSeat,
      });
      appendedEvents.push(...wsSync.appendedEvents);

      applied.push({
        seatId: cur.id, handle: cur.handle, kind: 'patch', summary: item.changesSummary,
        ...(promoting ? { promoted: true } : {}),
        ...(wsSync.skippedCopyTasks.length ? { skippedCopyTasks: wsSync.skippedCopyTasks } : {}),
      });
      revisedItems.push({
        seatId: cur.id, handle: cur.handle, kind: 'patch', scope: item.scope, summary: item.changesSummary,
        ...(promoting ? { promoted: true } : {}),
        before: item.before, after: item.after,
      });
    }

    // Phase 2: Dismissals & merges
    for (const item of dismissItems) {
      const cur = store.tasks.getSeat(taskId, item.seatId)!;
      const mergeTargetId = item.dismiss?.mergeIntoSeatId;
      const mergeTarget = mergeTargetId ? store.tasks.getSeat(taskId, mergeTargetId) : null;
      let migrated = 0;
      let deduplicated = 0;

      if (mergeTarget) {
        if (cur.memberId && mergeTarget.memberId && liveTask.projectDir) {
          const res = exec.deps.experience.mergeSeatExperiencesInTx(liveTask.projectDir, cur.memberId, mergeTarget.memberId, mergeTarget.handle, now, preResolvedRepoKey);
          migrated = res.migrated;
          deduplicated = res.deduplicated;
          totalMigrated += migrated;
          totalDeduplicated += deduplicated;
          if (res.dirs.length > 0) experienceMerges.push({ dirs: res.dirs, sourceHandle: cur.handle, targetHandle: mergeTarget.handle });
        }
        transferSeatChecks(store, taskId, cur, mergeTarget.id, touchSeat);
        if (cur.memberId && mergeTarget.memberId) {
          store.tasks.mergeWorkspaceMemberChecks(cur.memberId, mergeTarget.memberId, now);
        }
      }

      queueSeatRetireCleanup(store, cur, item.dismiss?.discardUnmergedWork === true, now, retireCleanupTasks);
      const relinked = exec.seatOps.markDismissedInTx(taskId, cur.id, now);
      seatsToRevoke.add(cur.id);
      touchSeat(taskId, cur.id);
      for (const rid of relinked) touchSeat(taskId, rid);

      if (cur.memberId) {
        store.tasks.retireWorkspaceMember(cur.memberId, now);
        for (const copy of copiesBySourceSeat.get(cur.id) ?? []) {
          const copyLive = store.tasks.getSeat(copy.taskId, copy.id) ?? copy;
          if (mergeTarget) {
            const otherTarget = store.tasks.seatForMember(copy.taskId, mergeTarget.memberId);
            if (otherTarget?.lifecycle === 'active' && otherTarget.id !== copy.id) {
              transferSeatChecks(store, copy.taskId, copyLive, otherTarget.id, touchSeat);
            }
          }
          queueSeatRetireCleanup(store, copyLive, false, now, retireCleanupTasks);
          const copyRelinked = exec.seatOps.markDismissedInTx(copy.taskId, copy.id, now);
          seatsToRevoke.add(copy.id);
          touchSeat(copy.taskId, copy.id);
          for (const rid of copyRelinked) touchSeat(copy.taskId, rid);
        }
      }

      const finalSummary = mergeTarget
        ? [
          `已合并 @${cur.handle} → @${mergeTarget.handle}`,
          ...(migrated > 0 || deduplicated > 0 ? [`迁移经验 ${migrated} 条${deduplicated > 0 ? `（去重合并 ${deduplicated} 条）` : ''}`] : []),
        ]
        : item.changesSummary;

      applied.push({
        seatId: cur.id, handle: cur.handle, kind: 'dismiss', summary: finalSummary,
        ...(mergeTarget ? { mergeInto: mergeTarget.handle, migratedExperiences: migrated, deduplicatedExperiences: deduplicated } : {}),
      });
      revisedItems.push({
        seatId: cur.id, handle: cur.handle, kind: 'dismiss', scope: item.scope, summary: finalSummary,
        ...(mergeTarget ? { mergeIntoHandle: mergeTarget.handle, migratedExperiences: migrated, deduplicatedExperiences: deduplicated } : {}),
        before: item.before,
      });
    }

    const auditLines = revisedItems.map((it) => `- @${it.handle}：${it.summary.join('；')}`);
    const auditPayload: SeatRevisedPayload = {
      type: 'seat_revised',
      gateSeq,
      rationale: plan.rationale,
      items: revisedItems,
      totalMigratedExperiences: totalMigrated,
      totalDeduplicatedExperiences: totalDeduplicated,
    };
    auditEv = store.board.appendEvent({
      taskId, kind: 'system', from: { kind: 'kernel' },
      body: `已完成成员治理变更（原因：${plan.rationale}）：\n${auditLines.join('\n')}`,
      refs: gateSeq !== null ? [gateSeq] : [],
      payload: auditPayload,
      createdAt: now,
    });
    appendedEvents.push({ taskId, seq: auditEv.seq });

    if (gateSeq !== null && gp) {
      const receiptEv = store.board.appendEvent({
        taskId, kind: 'system', from: { kind: 'kernel' },
        body: `${actorLabel}已批准并应用成员变更提议 #${gateSeq}（审计记录 #${auditEv.seq}）。`,
        refs: [gateSeq, auditEv.seq],
        payload: { type: 'roster_change_decision', gateSeq, decision: 'approve', auditSeq: auditEv.seq },
        createdAt: now,
      });
      receiptSeq = receiptEv.seq;
      store.board.insertDelivery(taskId, receiptEv.seq, liveTask.leadSeatId, 'lead');
      appendedEvents.push({ taskId, seq: receiptEv.seq });
      store.gates.updatePayload(taskId, gateSeq, {
        ...gp, status: 'approved', decidedAt: now, receiptSeq: receiptEv.seq, auditSeq: auditEv.seq,
        resolution: `${actorLabel}已批准并应用`,
      });
    }
    for (const tid of emittedTasks) store.tasks.touchTask(tid, now);
  });

  return {
    applied, emittedSeats, emittedTasks, appendedEvents, supersededOtherGates,
    experienceMerges, modelChangedSeats, sessionsToClosePostCommit, retireCleanupTasks,
    seatsToRevoke, auditEv, receiptSeq,
  };
}
