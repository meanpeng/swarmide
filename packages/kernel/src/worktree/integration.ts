import fs from 'node:fs';
import type { AbsPath, Seat, SeatId, TaskId } from '@swarmide/shared';
import type { Store } from '../db/store';
import { KernelError } from '../errors';
import type { KeyedMutex } from '../util/emitter';
import { shortOf } from '../util/ids';
import { assertNoLocalCommits, deliveryStatus, stageDelivery, unstageLocalPaths } from './delivery-paths';
import { localPathsOf } from './environment-store';
import { dirtyFiles, GIT_ID, gitExec, gitOrThrow, isAncestor, revParse, SHA_RE, unmergedFiles } from './git';
import { syncStashRef, syncWorktreeWithPrivateStash } from './private-stash';
import type { AutoCommitResult, IntegrateResult, SyncResult } from './worktree-types';

// Moving work between a seat worktree and the task's integration worktree: commit, verify, integrate, sync back.

export interface WorktreeSyncDeps {
  readonly store: Store;
  readonly mutex: KeyedMutex;
  readonly now: () => number;
}

export function assertSeatNotFrozen(store: Store, taskId: TaskId, seatId: SeatId): void {
  const reason = store.tasks.seatExt(taskId, seatId).frozenReason;
  if (reason) throw new KernelError('conflict', `工作树写锁已冻结（${reason}），禁止提交或合入该工作树`);
}

export function assertTaskNotFrozen(store: Store, taskId: TaskId): void {
  for (const s of store.tasks.listSeats(taskId)) {
    const reason = store.tasks.seatExt(taskId, s.id).frozenReason;
    if (reason) throw new KernelError('conflict', `成员 @${s.handle} 的工作树写锁已冻结（${reason}），请先解除冻结后再合入`);
  }
}

export async function detectForeignCommit(
  deps: Pick<WorktreeSyncDeps, 'store'>,
  taskId: TaskId,
  seatId: SeatId,
): Promise<{ from: string; to: string } | null> {
  const wt = deps.store.runtime.worktree(taskId, seatId);
  if (!wt || !fs.existsSync(wt.path)) return null;
  const head = await gitExec(wt.path, ['rev-parse', 'HEAD']);
  const cur = head.code === 0 ? head.stdout.trim() : '';
  if (!cur || !wt.headSha || cur === wt.headSha) return null;
  deps.store.runtime.updateWorktree(wt.path, { headSha: cur });
  return { from: wt.headSha, to: cur };
}

export async function commitSeatWork(
  deps: WorktreeSyncDeps,
  taskId: TaskId,
  seat: Seat,
  summary: string,
  worktreeSeatId: SeatId | null = seat.id,
  validate?: () => void,
): Promise<AutoCommitResult | null> {
  assertSeatNotFrozen(deps.store, taskId, seat.id);
  const wt = deps.store.runtime.worktree(taskId, worktreeSeatId);
  if (!wt || !fs.existsSync(wt.path)) return null;
  return deps.mutex.run(wt.repoRoot, async () => {
    const local = localPathsOf(deps.store, wt.path);
    if (local.length > 0) {
      const integration = wt.seatId ? deps.store.runtime.worktree(taskId, null) : null;
      const base = integration && fs.existsSync(integration.path) ? await revParse(integration.path) : wt.baseSha;
      await assertNoLocalCommits(wt.path, base, local);
      await unstageLocalPaths(wt.path, local);
    }
    const [statusOut, currentHead] = await Promise.all([deliveryStatus(wt.path, local), revParse(wt.path)]);
    assertSeatNotFrozen(deps.store, taskId, seat.id);
    validate?.();
    if (!statusOut.trim()) {
      const diffStat = (await gitExec(wt.path, ['diff', '--stat', `${wt.baseSha}..${currentHead}`])).stdout.trim();
      deps.store.runtime.updateWorktree(wt.path, { headSha: currentHead });
      return { committed: false, sha: currentHead, diffStat };
    }
    await stageDelivery(wt.path, local);
    const clean = summary.replace(/\r?\n/g, ' ').trim().slice(0, 120) || `Delivery from ${seat.handle}`;
    const msg = `[${seat.handle}] ${clean}\n\nCo-authored-by: ${seat.handle} (${seat.model.modelId}) <${seat.id}@swarmide.local>\n`;
    const commitRes = await gitExec(wt.path, [...GIT_ID, 'commit', '-m', msg]);
    if (commitRes.code !== 0) throw new KernelError('internal', `内核代提交失败：${(commitRes.stderr || commitRes.stdout).trim()}`);
    const newSha = await revParse(wt.path);
    const diffStat = (await gitExec(wt.path, ['diff', '--stat', `${wt.baseSha}..${newSha}`])).stdout.trim();
    deps.store.runtime.updateWorktree(wt.path, { headSha: newSha, state: 'ready' });
    return { committed: true, sha: newSha, diffStat };
  });
}

export async function inspectSeatDelivery(deps: WorktreeSyncDeps, taskId: TaskId, seatId: SeatId): Promise<{ path: AbsPath; sha: string }> {
  const wt = deps.store.runtime.worktree(taskId, seatId);
  if (!wt) throw new KernelError('conflict', '验证需要成员自己的 Git 工作树');
  return deps.mutex.run(wt.repoRoot, async () => {
    assertSeatNotFrozen(deps.store, taskId, seatId);
    const cur = deps.store.runtime.worktree(taskId, seatId);
    if (!cur || cur.path !== wt.path || !fs.existsSync(cur.path)) throw new KernelError('conflict', '成员工作树已变化，请重新准备验证');
    const sha = await revParse(cur.path);
    const status = await deliveryStatus(cur.path, localPathsOf(deps.store, cur.path));
    const finalSha = await revParse(cur.path);
    if (status || finalSha !== sha) throw new KernelError('conflict', '验证要求工作树干净且 HEAD 一致，请重新准备并运行验证');
    return { path: cur.path, sha };
  });
}

export async function integrateSeatBranch(
  deps: WorktreeSyncDeps,
  taskId: TaskId,
  seatId: SeatId,
  reviewed?: { sha: string; validate: () => void },
): Promise<IntegrateResult> {
  assertSeatNotFrozen(deps.store, taskId, seatId);
  const integration = deps.store.runtime.worktree(taskId, null);
  const seatWt = deps.store.runtime.worktree(taskId, seatId);
  if (!integration || !seatWt) throw new KernelError('not_found', 'worktree not found for integration');

  return deps.mutex.run(integration.repoRoot, async () => {
    assertSeatNotFrozen(deps.store, taskId, seatId);
    const [seatHead, intHeadBefore] = await Promise.all([revParse(seatWt.path), revParse(integration.path)]);
    const source = reviewed?.sha ?? seatHead;
    if (reviewed && (!SHA_RE.test(source) || !(await isAncestor(seatWt.path, source, seatHead)))) {
      throw new KernelError('conflict', '审查通过的提交已不在成员工作树的提交历史中，请重新提审');
    }
    const seatState = source === seatHead ? 'merged' : 'ready';
    const already = await isAncestor(integration.path, source, intHeadBefore);
    reviewed?.validate();
    if (already) {
      deps.store.runtime.updateWorktree(seatWt.path, { headSha: seatHead, state: seatState });
      return { status: 'up_to_date', integrationHead: intHeadBefore, conflictFiles: [] };
    }

    deps.store.runtime.updateWorktree(seatWt.path, { state: 'merging' });
    const mergeRes = await gitExec(integration.path, [
      ...GIT_ID,
      'merge',
      '--no-ff',
      source,
      '-m',
      `Integrate ${seatWt.branch} into ${integration.branch}`,
    ]);
    if (mergeRes.code === 0) {
      const newIntHead = await revParse(integration.path);
      deps.store.runtime.updateWorktree(integration.path, { headSha: newIntHead, state: 'ready' });
      deps.store.runtime.updateWorktree(seatWt.path, { headSha: seatHead, state: seatState });
      return { status: 'merged', integrationHead: newIntHead, conflictFiles: [] };
    }

    const conflictFiles = await unmergedFiles(integration.path);
    if (conflictFiles.length === 0) {
      deps.store.runtime.updateWorktree(seatWt.path, { state: 'ready' });
      throw new KernelError('conflict', (mergeRes.stderr || mergeRes.stdout).trim() || '合入失败');
    }
    await gitOrThrow(integration.path, ['merge', '--abort']);

    const [seatDirty, curSeatHead] = await Promise.all([dirtyFiles(seatWt.path), revParse(seatWt.path)]);
    if (seatDirty?.size === 0 && curSeatHead === source) {
      await gitExec(seatWt.path, [...GIT_ID, 'merge', '--no-ff', intHeadBefore, '-m', `Resolve conflict with ${integration.branch}`]);
    }
    deps.store.runtime.updateWorktree(seatWt.path, { state: 'conflicted' });
    return { status: 'conflict', integrationHead: intHeadBefore, conflictFiles };
  });
}

export async function syncSeatWorktreeFromIntegration(
  deps: WorktreeSyncDeps,
  taskId: TaskId,
  seatId: SeatId,
  opts: { stashDirty?: boolean } = {},
): Promise<SyncResult> {
  const skip = (reason: string, head: string | null = null): SyncResult => ({ status: 'skipped', head, conflictFiles: [], reason });
  const integration = deps.store.runtime.worktree(taskId, null);
  const seatWt = deps.store.runtime.worktree(taskId, seatId);
  if (!integration || !seatWt) return skip('尚无工作树或集成工作树');
  if (!fs.existsSync(seatWt.path) || !fs.existsSync(integration.path)) return skip('工作树目录不存在');
  if (deps.store.tasks.seatExt(taskId, seatId).frozenReason) return skip('工作树写锁已冻结');

  return deps.mutex.run(integration.repoRoot, async () => {
    const [intHead, seatHead] = await Promise.all([revParse(integration.path), revParse(seatWt.path)]);
    if (await isAncestor(seatWt.path, intHead, seatHead)) return { status: 'up_to_date', head: seatHead, conflictFiles: [], reason: null };
    const seatDirty = await dirtyFiles(seatWt.path);
    if (seatDirty === null) return skip('无法确认写岗工作树状态，未自动同步', seatHead);

    const ff = await isAncestor(seatWt.path, seatHead, intHead);
    let stashed = false;
    if (seatDirty.size > 0) {
      if (!opts.stashDirty)
        return skip('写岗工作树有未提交改动，未自动同步（避免覆盖作者工作；可传入 stashDirty: true 尝试安全暂存并同步）', seatHead);
      await unstageLocalPaths(seatWt.path, localPathsOf(deps.store, seatWt.path));
      const synced = await syncWorktreeWithPrivateStash({
        seatPath: seatWt.path,
        seatHead,
        intHead,
        intBranch: integration.branch,
        seatBranch: seatWt.branch,
        ff,
        ref: syncStashRef(`${shortOf(taskId, 6)}-${shortOf(seatId, 6)}-${deps.now()}`),
        msg: `swarmide-sync-${taskId}-${seatId}-${seatHead.slice(0, 8)}`,
        unmergedFiles,
      });
      if (!synced.ok) return { status: synced.kind, head: seatHead, conflictFiles: synced.conflictFiles, reason: synced.reason || null };
      stashed = true;
    } else {
      const res = await gitExec(
        seatWt.path,
        ff
          ? ['merge', '--ff-only', intHead]
          : [...GIT_ID, 'merge', '--no-ff', intHead, '-m', `Sync ${integration.branch} into ${seatWt.branch}`],
      );
      if (res.code !== 0) {
        const conflictFiles = await unmergedFiles(seatWt.path);
        if ((await gitExec(seatWt.path, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'])).code === 0)
          await gitExec(seatWt.path, ['merge', '--abort']);
        return { status: 'conflict', head: seatHead, conflictFiles, reason: (res.stderr || res.stdout).trim().slice(0, 300) || null };
      }
    }
    const newHead = await revParse(seatWt.path);
    deps.store.runtime.updateWorktree(seatWt.path, { headSha: newHead, state: 'ready' });
    return {
      status: ff ? 'fast_forward' : 'merged',
      head: newHead,
      conflictFiles: [],
      reason: null,
      ...(stashed ? { stashed: true } : {}),
    };
  });
}
