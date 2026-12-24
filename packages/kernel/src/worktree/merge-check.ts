import type { AbsPath, MergePreviewResult, TaskId, WorktreeInfo } from '@swarmide/shared';
import { KernelError } from '../errors';
import { deliveryStatus } from './delivery-paths';
import { readDiffStats } from './diff-stats';
import { localPathsOf } from './environment-store';
import { dirtyFiles, GIT_ID, gitExec, resolveTargetBranch, revParse, touchedFiles, unmergedFiles } from './git';
import { assertTaskNotFrozen, type WorktreeSyncDeps } from './integration';
import type { MergeApplyOutcome } from './merge-apply';

// Landing the integration branch on the target: preview, pre-merge check, re-integration of a moved target.

export async function mergePreview(deps: Pick<WorktreeSyncDeps, 'store'>, taskId: TaskId): Promise<MergePreviewResult> {
  if (!deps.store.tasks.getTask(taskId)) throw new KernelError('not_found', `task ${taskId} not found`);
  const integration = deps.store.runtime.worktree(taskId, null);
  if (!integration) throw new KernelError('conflict', '该任务尚未创建集成工作树，没有可合入的代码变更');
  const repoRoot = integration.repoRoot;
  const { branch: targetBranch, ref: targetRef } = await resolveTargetBranch(repoRoot, deps.store.tasks.taskExt(taskId).targetBranch);
  const [targetHead, candidateSha, dirty] = await Promise.all([
    revParse(repoRoot, targetRef),
    revParse(integration.path),
    dirtyFiles(repoRoot),
  ]);
  const range = `${targetHead}...${candidateSha}`;
  const [stat, diffStats] = await Promise.all([gitExec(repoRoot, ['diff', '--stat', range]), readDiffStats(repoRoot, range)]);
  if (!diffStats) throw new KernelError('conflict', '无法读取候选提交的变更统计');
  const diffStat = stat.stdout.trim();
  const checks = deps.store.workflow.assignmentsOf(taskId).map((a) => ({
    name: `assignment:${a.id}`,
    ok:
      a.state === 'accepted'
        ? true
        : a.state === 'arbitrating' || a.state === 'needs_user' || a.state === 'changes_requested'
          ? false
          : null,
  }));
  const mainDirty = dirty === null || dirty.size > 0;
  const mainDirtyOverlap =
    dirty && dirty.size > 0 ? (await touchedFiles(repoRoot, targetHead, candidateSha)).filter((f) => dirty.has(f)) : [];
  return { targetBranch, targetHead, candidateSha, diffStat, diffStats, checks, mainDirty, mainDirtyOverlap };
}

export async function prepareMergeCheck(
  deps: WorktreeSyncDeps,
  taskId: TaskId,
  targetHead: string,
  candidateSha: string,
  signal: AbortSignal,
): Promise<{ repoRoot: AbsPath; candidateSha: string }> {
  const integration = deps.store.runtime.worktree(taskId, null);
  if (!integration) throw new KernelError('conflict', '该任务尚未创建集成工作树');
  return deps.mutex.run(integration.repoRoot, async () => {
    signal.throwIfAborted();
    assertTaskNotFrozen(deps.store, taskId);
    const preview = await mergePreview(deps, taskId);
    if (preview.targetHead !== targetHead || preview.candidateSha !== candidateSha)
      throw new KernelError('conflict', '目标或候选提交已变化，请刷新预览后重新检查');
    if (preview.diffStats.files === 0) throw new KernelError('conflict', '没有可检查的合入变更');
    const pendingDelivery = (await deliveryStatus(integration.path, localPathsOf(deps.store, integration.path))).trim();
    if (pendingDelivery.length > 0) throw new KernelError('conflict', '集成工作树有未提交改动，请先刷新预览后再检查');
    const anc = await gitExec(integration.path, ['merge-base', '--is-ancestor', targetHead, candidateSha]);
    if (anc.code === 0) return { repoRoot: integration.repoRoot, candidateSha };
    if (anc.code !== 1) throw new KernelError('conflict', '无法确认集成分支的提交关系');
    const dirty = await dirtyFiles(integration.path);
    if (!dirty || dirty.size > 0) throw new KernelError('conflict', '集成工作树有未提交改动，请先处理后再检查');
    signal.throwIfAborted();
    const reint = await reintegrateTarget(deps, integration, preview.targetBranch, targetHead);
    if (reint.status === 'conflict')
      throw new KernelError('conflict', `集成分支与目标分支有冲突：${reint.conflictFiles?.join('、') || '请检查集成工作树'}`);
    return { repoRoot: integration.repoRoot, candidateSha: await revParse(integration.path) };
  });
}

export async function reintegrateTarget(
  deps: Pick<WorktreeSyncDeps, 'store'>,
  integration: WorktreeInfo,
  targetBranch: string,
  targetHead: string,
): Promise<MergeApplyOutcome> {
  const reint = await gitExec(integration.path, [
    ...GIT_ID,
    'merge',
    '--no-ff',
    targetHead,
    '-m',
    `Re-integrate ${targetBranch} (${targetHead.slice(0, 8)}) into ${integration.branch}`,
  ]);
  if (reint.code !== 0) {
    const conflictFiles = await unmergedFiles(integration.path);
    await gitExec(integration.path, ['merge', '--abort']);
    deps.store.runtime.updateWorktree(integration.path, { state: 'conflicted' });
    return { status: 'conflict', mergedSha: null, conflictFiles };
  }
  deps.store.runtime.updateWorktree(integration.path, { headSha: await revParse(integration.path), state: 'ready' });
  return { status: 'stale', mergedSha: null };
}
