import fs from 'node:fs';
import type { AbsPath, BoardRecord, TaskId, WorktreeCleanupReport, WorktreeInfo } from '@swarmide/shared';
import type { MergeIntent, Store } from '../db/store';
import { KernelError } from '../errors';
import { gitExec } from '../worktree/git';
import { applyPrivateStash, deletePrivateStashRef, mergeStashRef, readPrivateStashSha } from '../worktree/private-stash';
import { emitTask, type OrchestratorContext } from './context';

export interface MergeFinalizationResult {
  receipt: BoardRecord;
  newlyCreatedReceipt: boolean;
  integration: WorktreeInfo | null;
}

/**
 * Atomically commit merge completion in a single SQLite transaction:
 * 1) integration worktree state -> 'merged'
 * 2) unique `merge_applied` receipt event (idempotent by mergedSha/candidateSha)
 * 3) task status -> 'completed' (unless archived)
 * 4) merge_intents row -> 'completed' with `cleanup_pending = 1`
 */
export function finalizeMergeInTx(
  store: Store,
  params: {
    intentId: string;
    taskId: TaskId;
    integrationPath: AbsPath;
    candidateSha: string;
    mergedSha: string;
    now: number;
    markStashRestored?: boolean;
    discoveredStash?: { sha: string; ref: string };
  },
): MergeFinalizationResult {
  const { intentId, taskId, integrationPath, candidateSha, mergedSha, now, markStashRestored, discoveredStash } = params;
  return store.tx(() => {
    if (discoveredStash) store.runtime.recordMergeIntentStash(intentId, discoveredStash.sha, discoveredStash.ref, now);
    if (markStashRestored) store.runtime.markMergeIntentStashRestored(intentId, now);
    const wt = store.runtime.worktreeByPath(integrationPath);
    if (wt && wt.state !== 'removed') {
      store.runtime.updateWorktree(integrationPath, { state: 'merged', headSha: candidateSha });
    }

    const intent = store.runtime.getMergeIntent(intentId);
    let receipt: BoardRecord | null = intent?.receiptSeq ? store.board.getEvent(taskId, intent.receiptSeq) : null;
    if (!receipt) {
      const last = store.board.lastSystemEvent(taskId, 'merge_applied');
      const lp = last?.payload as { mergedSha?: unknown; candidateSha?: unknown } | null;
      if (last && lp?.mergedSha === mergedSha && lp?.candidateSha === candidateSha) {
        receipt = last;
      }
    }
    let newlyCreatedReceipt = false;
    if (!receipt) {
      receipt = store.board.appendEvent({
        taskId,
        kind: 'system',
        from: { kind: 'kernel' },
        body: '任务已合入目标分支。',
        payload: { type: 'merge_applied', mergedSha, candidateSha },
        createdAt: now,
      });
      newlyCreatedReceipt = true;
    }

    const task = store.tasks.getTask(taskId);
    if (task && task.status !== 'archived' && task.status !== 'completed') {
      store.tasks.updateTask(taskId, { status: 'completed' }, now);
    }

    store.runtime.completeMergeIntent(intentId, {
      mergedSha,
      receiptSeq: receipt.seq,
      cleanupPending: true,
      updatedAt: now,
    });

    return { receipt, newlyCreatedReceipt, integration: store.runtime.worktreeByPath(integrationPath) };
  });
}

type DiskInspection =
  | { kind: 'confirmed'; mergedSha: string; stashRecovered: boolean; discoveredSha?: string; discoveredRef?: string }
  | { kind: 'uncertain'; currentHead: string | null; reason: string };

async function verifyOrRecoverIntentStash(
  intent: MergeIntent,
  mergedSha: string,
): Promise<{ ok: true; recovered: boolean; discoveredSha?: string; discoveredRef?: string } | { ok: false; reason: string }> {
  const stashRef = mergeStashRef(intent.id);
  const pinnedSha = await readPrivateStashSha(intent.repoRoot, stashRef);

  if (intent.stashRestored) return { ok: true, recovered: false };
  // Even if process crashed AFTER pinning private ref and BEFORE recordMergeIntentStash wrote stashSha to SQLite,
  // deriving stashRef from intent.id still locates our exact immutable stash commit.
  const targetSha = intent.stashSha ?? pinnedSha;
  if (!targetSha) return { ok: true, recovered: false };

  if (!pinnedSha || pinnedSha !== targetSha) {
    return {
      ok: false,
      reason: `合入已推进至 ${mergedSha.slice(0, 7)}，但合入前固定的临时暂存 ${stashRef}（${targetSha.slice(0, 7)}）未能确认恢复或引用已变更，请人工核对主工作区改动`,
    };
  }
  const [headCheck, diffWorktree, diffIndex] = await Promise.all([
    gitExec(intent.repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD']),
    gitExec(intent.repoRoot, ['diff', '--quiet']),
    gitExec(intent.repoRoot, ['diff', '--cached', '--quiet']),
  ]);
  if (headCheck.code !== 0 || headCheck.stdout.trim() !== mergedSha || diffWorktree.code !== 0 || diffIndex.code !== 0) {
    return {
      ok: false,
      reason: `合入已推进至 ${mergedSha.slice(0, 7)}，但主工作区已有已跟踪/暂存改动或 HEAD 不一致，未能自动恢复暂存 ${stashRef}（${targetSha.slice(0, 7)}），请人工对账`,
    };
  }
  const applied = await applyPrivateStash(intent.repoRoot, targetSha, false);
  if (!applied.ok) {
    return {
      ok: false,
      reason: `合入已推进至 ${mergedSha.slice(0, 7)}，但恢复暂存 ${stashRef}（${targetSha.slice(0, 7)}）失败：${applied.err || 'stash apply 失败'}，请人工对账`,
    };
  }
  // Best-effort atomic CAS ref cleanup after user edits are already restored on disk & in index.
  await deletePrivateStashRef(intent.repoRoot, stashRef, targetSha);
  return {
    ok: true,
    recovered: true,
    ...(intent.stashSha === null ? { discoveredSha: targetSha, discoveredRef: stashRef } : {}),
  };
}

async function inspectMergeIntentOnDisk(intent: MergeIntent): Promise<DiskInspection> {
  if (!fs.existsSync(intent.repoRoot)) {
    return { kind: 'uncertain', currentHead: null, reason: `仓库目录不存在（${intent.repoRoot}），无法确认合入结果` };
  }
  const mergeHead = await gitExec(intent.repoRoot, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']);
  if (mergeHead.code === 0) {
    return { kind: 'uncertain', currentHead: null, reason: '仓库仍处于未完成的 Git 合并状态（存在 MERGE_HEAD），需人工检查后处理' };
  }
  const headRes = await gitExec(intent.repoRoot, ['rev-parse', '--verify', '--quiet', intent.targetRef]);
  if (headRes.code !== 0 || !headRes.stdout.trim()) {
    return { kind: 'uncertain', currentHead: null, reason: `无法读取目标引用 ${intent.targetRef} 的当前提交` };
  }
  const currentHead = headRes.stdout.trim();

  let confirmedMergedSha: string | null = null;
  // Case 1: Unique fast-forward confirmation (targetRef moved from expectedTargetHead directly to candidateSha)
  if (currentHead === intent.candidateSha && intent.candidateSha !== intent.expectedTargetHead) {
    const anc = await gitExec(intent.repoRoot, ['merge-base', '--is-ancestor', intent.expectedTargetHead, currentHead]);
    if (anc.code === 0) confirmedMergedSha = currentHead;
  }

  // Case 2: Unique --no-ff merge commit confirmation (exact two parents: [expectedTargetHead, candidateSha])
  if (!confirmedMergedSha) {
    const parentsRes = await gitExec(intent.repoRoot, ['rev-list', '--parents', '-n', '1', currentHead]);
    if (parentsRes.code === 0) {
      const parts = parentsRes.stdout.trim().split(/\s+/).filter(Boolean);
      if (parts.length === 3 && parts[0] === currentHead && parts[1] === intent.expectedTargetHead && parts[2] === intent.candidateSha) {
        confirmedMergedSha = currentHead;
      }
    }
  }

  if (confirmedMergedSha) {
    const stashCheck = await verifyOrRecoverIntentStash(intent, confirmedMergedSha);
    if (!stashCheck.ok) return { kind: 'uncertain', currentHead: confirmedMergedSha, reason: stashCheck.reason };
    return {
      kind: 'confirmed',
      mergedSha: confirmedMergedSha,
      stashRecovered: stashCheck.recovered,
      ...(stashCheck.discoveredSha ? { discoveredSha: stashCheck.discoveredSha, discoveredRef: stashCheck.discoveredRef } : {}),
    };
  }

  const stashRef = mergeStashRef(intent.id);
  const pinnedSha = intent.stashRestored ? null : (intent.stashSha ?? await readPrivateStashSha(intent.repoRoot, stashRef));
  const stashNote = pinnedSha
    ? `；另有未恢复的私有暂存 ${stashRef}（${pinnedSha.slice(0, 7)}）`
    : '';
  if (currentHead === intent.expectedTargetHead) {
    return {
      kind: 'uncertain',
      currentHead,
      reason: `目标引用 ${intent.targetRef} 仍停留在合入前提交 ${intent.expectedTargetHead.slice(0, 7)}，合入可能未执行或中断${stashNote}，请人工核对后再决定是否重新合入`,
    };
  }
  return {
    kind: 'uncertain',
    currentHead,
    reason: `目标引用 ${intent.targetRef} 已变更为 ${currentHead.slice(0, 7)}（原预期 ${intent.expectedTargetHead.slice(0, 7)} + ${intent.candidateSha.slice(0, 7)}）${stashNote}，无法唯一确认本次合入，请人工对账`,
  };
}

/**
 * Reconcile pending merge intents and deferred post-merge worktree cleanups at kernel startup.
 * Never re-runs mutating Git merge commands automatically.
 */
export async function reconcileMergeIntentsOnStartup(
  ctx: OrchestratorContext,
  cleanupTask: (taskId: TaskId) => Promise<WorktreeCleanupReport>,
): Promise<void> {
  const { store } = ctx;

  for (const intent of store.runtime.listMergeIntentsByState('pending')) {
    const task = store.tasks.getTask(intent.taskId);
    if (!task) {
      store.runtime.updateMergeIntentState(intent.id, 'aborted', ctx.now(), 'task no longer exists');
      continue;
    }
    const inspected = await inspectMergeIntentOnDisk(intent);
    const now = ctx.now();
    if (inspected.kind === 'confirmed') {
      const done = finalizeMergeInTx(store, {
        intentId: intent.id,
        taskId: intent.taskId,
        integrationPath: intent.integrationPath,
        candidateSha: intent.candidateSha,
        mergedSha: inspected.mergedSha,
        now,
        markStashRestored: inspected.stashRecovered,
        ...(inspected.discoveredSha && inspected.discoveredRef
          ? { discoveredStash: { sha: inspected.discoveredSha, ref: inspected.discoveredRef } }
          : {}),
      });
      if (done.integration) ctx.emit('worktree/updated', { worktree: done.integration });
      if (done.newlyCreatedReceipt) ctx.emit('board/appended', { event: done.receipt });
      emitTask(ctx, intent.taskId);
    } else {
      const ev = store.tx(() => {
        store.runtime.updateMergeIntentState(intent.id, 'needs_reconcile', now, inspected.reason);
        return store.board.appendEvent({
          taskId: intent.taskId,
          kind: 'system',
          from: { kind: 'kernel' },
          body: `[合入对账提醒] 上次合入任务时进程异常中断：${inspected.reason}。内核已标记为待人工对账，未自动重试 Git 合入。`,
          payload: {
            type: 'merge_needs_reconcile',
            intentId: intent.id,
            targetRef: intent.targetRef,
            expectedTargetHead: intent.expectedTargetHead,
            candidateSha: intent.candidateSha,
            currentHead: inspected.currentHead,
            stashSha: intent.stashSha,
            stashRestored: intent.stashRestored,
            reason: inspected.reason,
          },
          createdAt: now,
        });
      });
      ctx.emit('board/appended', { event: ev });
      ctx.emit('kernel/notice', {
        level: 'warn',
        taskId: intent.taskId,
        message: `任务「${task.title}」上次合入中断，需人工对账：${inspected.reason}`,
      });
    }
  }

  for (const intent of store.runtime.listMergeIntentsNeedingCleanup()) {
    const task = store.tasks.getTask(intent.taskId);
    if (!task) {
      store.runtime.clearMergeIntentCleanup(intent.id, ctx.now());
      continue;
    }
    try {
      const report = await cleanupTask(intent.taskId);
      if (!(report.failed && report.failed.length > 0)) {
        store.runtime.clearMergeIntentCleanup(intent.id, ctx.now());
      }
    } catch {
      // Leave cleanup_pending = 1 so the next startup retries cleanly.
    }
  }
}

/**
 * Resolve a `needs_reconcile` merge intent after manual repository verification so future merges are unblocked.
 */
export function resolveMergeReconcileIntent(
  store: Store,
  taskId: TaskId,
  intentId: string,
  now: number,
  note?: string,
): MergeIntent {
  const intent = store.runtime.getMergeIntent(intentId);
  if (!intent || intent.taskId !== taskId) throw new KernelError('not_found', `未找到合入意图：${intentId}`);
  if (intent.state !== 'needs_reconcile') throw new KernelError('conflict', `合入意图 ${intentId} 当前状态为 ${intent.state}，无需人工对账解除`);
  store.runtime.updateMergeIntentState(intentId, 'aborted', now, note ?? '已人工核实仓库状态并解除待对账阻塞');
  return store.runtime.getMergeIntent(intentId)!;
}
