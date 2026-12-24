import type { AbsPath, BoardRecord, Task, TaskId, WorktreeInfo } from '@swarmide/shared';
import type { Store } from '../db/store';
import { KernelError } from '../errors';
import { newId } from '../util/ids';
import { deliveryStatus } from './delivery-paths';
import { localPathsOf } from './environment-store';
import { gitExec, gitOrThrow } from './git';
import {
  applyPrivateStash,
  cleanWorktreeAfterPrivateStash,
  createPrivateStash,
  deletePrivateStashRef,
  mergeStashRef,
  readPrivateStashSha,
  restorePrivateStashOnFailure,
  type GitExecFn,
} from './private-stash';

export { mergeStashRef, readPrivateStashSha, type GitExecFn };

const GIT_ID = ['-c', 'user.name=SwarmIDE Kernel', '-c', 'user.email=kernel@swarmide.local'];

export interface MergeApplyTestHooks {
  onAfterStashPinnedBeforeDbRecord?: (ctx: { intentId: string; taskId: TaskId; stashSha: string; stashRef: string }) => void;
  onAfterGitMergeBeforeStashPop?: (ctx: {
    intentId: string;
    taskId: TaskId;
    mergedSha: string;
    stashSha: string | null;
    stashRef: string | null;
  }) => Promise<void> | void;
  onAfterGitMerge?: (ctx: { intentId: string; taskId: TaskId; mergedSha: string }) => void;
  onAfterDbCommit?: (ctx: { intentId: string; taskId: TaskId; mergedSha: string }) => void;
}

export interface MergeApplyOutcome {
  status: 'merged' | 'stale' | 'conflict';
  mergedSha: string | null;
  conflictFiles?: string[];
  receipt?: BoardRecord;
  intentId?: string;
}

export interface MergeApplyHelpers {
  store: Store;
  now: () => number;
  assertTaskNotFrozen: (taskId: TaskId) => void;
  resolveTargetBranch: (repoRoot: AbsPath, stored: string | null) => Promise<{ branch: string; ref: string }>;
  revParse: (dir: AbsPath, ref?: string) => Promise<string>;
  parsePorcelainPaths: (stdout: string) => string[];
  touchedFiles: (repoRoot: AbsPath, base: string, head: string) => Promise<string[]>;
  reintegrateTarget: (integration: WorktreeInfo, targetBranch: string, targetHead: string) => Promise<MergeApplyOutcome>;
  unmergedFiles: (dir: AbsPath) => Promise<string[]>;
  hooks?: MergeApplyTestHooks;
}

export type MergeFinalizer = (ctx: {
  intentId: string;
  taskId: TaskId;
  integrationPath: AbsPath;
  candidateSha: string;
  mergedSha: string;
  now: number;
}) => { receipt: BoardRecord };

export async function executeMergeApplyLocked(
  helpers: MergeApplyHelpers,
  params: {
    task: Task;
    integration: WorktreeInfo;
    expectedTargetHead: string;
    expectedCandidateSha: string;
    storedTargetBranch: string | null;
    validateChecks?: (task: Task, targetHead: string, candidateSha: string) => void;
    finalizeInTx?: MergeFinalizer;
  },
): Promise<MergeApplyOutcome> {
  const { store, now } = helpers;
  const { task, integration, expectedTargetHead, expectedCandidateSha, storedTargetBranch, validateChecks, finalizeInTx } = params;
  const taskId = task.id;
  const repoRoot = integration.repoRoot;

  helpers.assertTaskNotFrozen(taskId);
  const existingBlocking = store.runtime.listMergeIntentsOfTask(taskId).find((i) => i.state === 'pending' || i.state === 'needs_reconcile');
  if (existingBlocking) {
    throw new KernelError(
      'conflict',
      `该任务存在未完成或待对账的合入意图（${existingBlocking.id}，状态 ${existingBlocking.state}），请先核对仓库状态`,
    );
  }

  const candidateSha = await helpers.revParse(integration.path);
  if (candidateSha !== expectedCandidateSha) return { status: 'stale', mergedSha: null };
  // Never merge past uncommitted deliverable changes made in an isolated/forked integration worktree after preview.
  if ((await deliveryStatus(integration.path, localPathsOf(store, integration.path))).trim().length > 0) {
    return { status: 'stale', mergedSha: null };
  }
  const { branch: targetBranch, ref: targetRef } = await helpers.resolveTargetBranch(repoRoot, storedTargetBranch);
  const currentTargetHead = await helpers.revParse(repoRoot, targetRef);
  if (currentTargetHead !== expectedTargetHead) return helpers.reintegrateTarget(integration, targetBranch, currentTargetHead);

  const currentBranch = (await gitExec(repoRoot, ['symbolic-ref', '--short', 'HEAD'])).stdout.trim();
  if (targetBranch !== 'HEAD' && currentBranch !== targetBranch) {
    throw new KernelError(
      'conflict',
      `主工作区当前分支为 ${currentBranch || '(detached)'}，与目标分支 ${targetBranch} 不一致；请先在主工作区切回 ${targetBranch} 后重试合入`,
    );
  }

  const dirtyLines = (await gitOrThrow(repoRoot, ['status', '--porcelain'])).split('\n').filter((l) => l.length >= 4);
  const hasStaged = dirtyLines.some((l) => l[0] !== ' ' && l[0] !== '?');
  if (dirtyLines.length > 0) {
    const dirtySet = new Set(helpers.parsePorcelainPaths(dirtyLines.join('\n')));
    const overlapping = (await helpers.touchedFiles(repoRoot, currentTargetHead, candidateSha)).filter((f) => dirtySet.has(f));
    if (overlapping.length > 0) return { status: 'conflict', mergedSha: null, conflictFiles: overlapping };
  }

  const currentTask = store.tasks.getTask(taskId)!;
  if (currentTask.status === 'archived') throw new KernelError('conflict', '任务已归档');
  const checksRequired = Boolean(currentTask.contract?.deliveryChecks?.length);
  if (checksRequired) {
    if (!validateChecks) throw new KernelError('conflict', '请先运行并通过集成检查');
    validateChecks(currentTask, currentTargetHead, candidateSha);
  }

  // Persist durable merge intent BEFORE executing any mutating Git command.
  const intentId = newId('mi');
  const startedAt = now();
  store.runtime.insertMergeIntent({
    id: intentId,
    taskId,
    repoRoot,
    targetBranch,
    targetRef,
    expectedTargetHead: currentTargetHead,
    candidateSha,
    integrationPath: integration.path,
    state: 'pending',
    createdAt: startedAt,
    updatedAt: startedAt,
  });

  let stashSha: string | null = null;
  let stashRef: string | null = null;
  if (hasStaged) {
    const stashMsg = `swarmide-merge-preserve-${intentId}-${currentTargetHead.slice(0, 8)}`;
    const s = await createPrivateStash(repoRoot, mergeStashRef(intentId), stashMsg);
    if (!s.ok || !s.sha) {
      store.runtime.updateMergeIntentState(intentId, 'aborted', now(), `private stash failed: ${s.err}`);
      return { status: 'conflict', mergedSha: null, conflictFiles: s.collidingPaths };
    }
    stashSha = s.sha;
    stashRef = s.ref;
    helpers.hooks?.onAfterStashPinnedBeforeDbRecord?.({ intentId, taskId, stashSha, stashRef });
    store.runtime.recordMergeIntentStash(intentId, stashSha, stashRef, now());
    const cleaned = await cleanWorktreeAfterPrivateStash(repoRoot, s.capturedUntracked);
    if (!cleaned.ok) {
      if (cleaned.mutated) {
        const restored = await restorePrivateStashOnFailure(repoRoot, currentTargetHead, stashRef, stashSha);
        if (restored) store.runtime.markMergeIntentStashRestored(intentId, now());
        store.runtime.updateMergeIntentState(
          intentId,
          restored ? 'aborted' : 'needs_reconcile',
          now(),
          `worktree clean/reset failed after pinning ${stashRef} (${stashSha.slice(0, 7)}): ${cleaned.err}`,
        );
      } else {
        // Digest drift detected BEFORE any file deletion or reset --hard: workspace is 100% untouched.
        await deletePrivateStashRef(repoRoot, stashRef, stashSha);
        store.runtime.markMergeIntentStashRestored(intentId, now());
        store.runtime.updateMergeIntentState(intentId, 'aborted', now(), cleaned.err);
      }
      return { status: 'conflict', mergedSha: null, conflictFiles: cleaned.driftedPaths };
    }
  }

  const mergeRes = await gitExec(repoRoot, [
    ...GIT_ID,
    'merge',
    checksRequired ? '--ff-only' : '--no-ff',
    candidateSha,
    '-m',
    `Merge SwarmIDE task "${task.title}" (${integration.branch})`,
  ]);
  if (mergeRes.code !== 0) {
    const conflictFiles = await helpers.unmergedFiles(repoRoot);
    if ((await gitExec(repoRoot, ['rev-parse', '--verify', 'MERGE_HEAD'])).code === 0) await gitExec(repoRoot, ['merge', '--abort']);
    let stashOk = true;
    if (stashSha && stashRef) {
      stashOk = (await applyPrivateStash(repoRoot, stashSha, true)).ok;
      if (stashOk) {
        store.runtime.markMergeIntentStashRestored(intentId, now());
        await deletePrivateStashRef(repoRoot, stashRef, stashSha);
      }
    }
    store.runtime.updateMergeIntentState(
      intentId,
      stashOk ? 'aborted' : 'needs_reconcile',
      now(),
      stashOk
        ? `git merge conflict: ${conflictFiles.join(', ')}`
        : `git merge failed and private stash ${stashRef} (${stashSha?.slice(0, 7)}) could not be confirmed restored`,
    );
    return { status: 'conflict', mergedSha: null, conflictFiles };
  }

  const mergedSha = await helpers.revParse(repoRoot);
  await helpers.hooks?.onAfterGitMergeBeforeStashPop?.({ intentId, taskId, mergedSha, stashSha, stashRef });

  if (stashSha && stashRef) {
    const applied = await applyPrivateStash(repoRoot, stashSha, true);
    if (!applied.ok) {
      const restored = await restorePrivateStashOnFailure(repoRoot, currentTargetHead, stashRef, stashSha);
      if (restored) store.runtime.markMergeIntentStashRestored(intentId, now());
      store.runtime.updateMergeIntentState(
        intentId,
        restored ? 'aborted' : 'needs_reconcile',
        now(),
        restored
          ? 'git stash apply failed after merge; restored target head and stash'
          : `git stash apply failed after merge and recovery of ${stashRef} (${stashSha.slice(0, 7)}) could not be confirmed`,
      );
      return { status: 'conflict', mergedSha: null, conflictFiles: applied.conflictFiles };
    }
    // Mark restored BEFORE best-effort private ref CAS delete so a ref-cleanup failure never rolls back restored user changes.
    store.runtime.markMergeIntentStashRestored(intentId, now());
    await deletePrivateStashRef(repoRoot, stashRef, stashSha);
  }

  helpers.hooks?.onAfterGitMerge?.({ intentId, taskId, mergedSha });

  const committedAt = now();
  const receipt = finalizeInTx
    ? finalizeInTx({ intentId, taskId, integrationPath: integration.path, candidateSha, mergedSha, now: committedAt }).receipt
    : store.tx(() => {
        store.runtime.updateWorktree(integration.path, { state: 'merged', headSha: candidateSha });
        const ev = store.board.appendEvent({
          taskId,
          kind: 'system',
          from: { kind: 'kernel' },
          body: '任务已合入目标分支。',
          payload: { type: 'merge_applied', mergedSha, candidateSha },
          createdAt: committedAt,
        });
        store.runtime.completeMergeIntent(intentId, { mergedSha, receiptSeq: ev.seq, cleanupPending: false, updatedAt: committedAt });
        return ev;
      });

  helpers.hooks?.onAfterDbCommit?.({ intentId, taskId, mergedSha });
  return { status: 'merged', mergedSha, receipt, intentId };
}
