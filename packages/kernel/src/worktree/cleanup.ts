import fs from 'node:fs';
import path from 'node:path';
import type { AbsPath, SeatId, TaskId, WorktreeCleanupReport, WorktreeInfo } from '@swarmide/shared';
import type { Store } from '../db/store';
import { shortOf } from '../util/ids';
import { leadUsesIntegrationWorktree } from '../util/lead-worktree';
import { gitExec } from './git';
import type { GitExecFn } from './merge-apply';

const REGENERABLE_IGNORED = new Set([
  'dist',
  'build',
  'out',
  'coverage',
  '.turbo',
  '.next',
  '.nuxt',
  '.vite',
  '.cache',
  '.parcel-cache',
  '.rollup.cache',
  '.svelte-kit',
  '.output',
  'storybook-static',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
]);

function isRegenerableIgnored(relPath: string): boolean {
  const segs = relPath.replace(/\\/g, '/').split('/').filter(Boolean);
  return segs.length > 0 && (segs[segs.length - 1]!.endsWith('.tsbuildinfo') || segs.some((s) => REGENERABLE_IGNORED.has(s)));
}

export async function unregisteredIgnored(wt: WorktreeInfo, runGit: GitExecFn = gitExec): Promise<string[] | null> {
  const r = await runGit(wt.path, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z']);
  if (r.code !== 0) return null;
  const deps = wt.clonedDeps.map((d) => d.replace(/\/+$/, '')).filter(Boolean);
  const allowed = (rel: string) => {
    const q = rel.replace(/\/+$/, '');
    return deps.some((d) => q === d || q.startsWith(`${d}/`)) || isRegenerableIgnored(q);
  };
  const offending: string[] = [];
  for (const p of r.stdout.split('\0').filter(Boolean)) {
    if (allowed(p)) continue;
    if (p.endsWith('/')) {
      const sub = await runGit(wt.path, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', p.replace(/\/+$/, '')]);
      if (sub.code !== 0) return null;
      const subFiles = sub.stdout.split('\0').filter(Boolean);
      if (subFiles.length > 0 && subFiles.every(allowed)) continue;
    }
    offending.push(p);
  }
  return offending;
}

export async function cleanupTaskWorktreesLocked(
  deps: {
    store: Store;
    now: () => number;
    runGit: GitExecFn;
    dirtyFiles: (wtPath: AbsPath) => Promise<Set<string> | null>;
    deleteBranchIfAt: (repoRoot: AbsPath, branch: string, verifiedSha: string) => Promise<boolean>;
  },
  taskId: TaskId,
  repoRoot: AbsPath,
  targetBranch: string | null,
  keepPaths?: Map<AbsPath, string>,
): Promise<WorktreeCleanupReport> {
  const { store, now, runGit, dirtyFiles, deleteBranchIfAt } = deps;
  const checkAncestor = async (a: string, b: string): Promise<'yes' | 'no' | 'error'> => {
    const r = await runGit(repoRoot, ['merge-base', '--is-ancestor', a, b]);
    return r.code === 0 ? 'yes' : r.code === 1 ? 'no' : 'error';
  };
  const report: WorktreeCleanupReport = { removed: [], deletedBranches: [], retained: [] };
  const failEntry = (pathKey: AbsPath, branch: string, seatId: SeatId | null, reason: string) => {
    (report.failed ??= []).push({ path: pathKey, branch, seatId, reason });
  };

  const all = store.runtime.worktrees(taskId);
  const targetRef = targetBranch && targetBranch !== 'HEAD' ? `refs/heads/${targetBranch}` : 'HEAD';
  const targetRes = await runGit(repoRoot, ['rev-parse', '--verify', '--quiet', targetRef]);
  if (targetRes.code !== 0 || !targetRes.stdout.trim()) {
    failEntry(repoRoot, targetRef, null, `无法读取目标引用 ${targetRef}（git exit ${targetRes.code}），待重试清理`);
    return report;
  }
  const targetHead = targetRes.stdout.trim();
  const retainedBranches = new Set<string>();

  for (const wt of [...all.filter((w) => w.seatId !== null), ...all.filter((w) => w.seatId === null)]) {
    const keep = (reason: string) => {
      report.retained.push({ path: wt.path, branch: wt.branch, seatId: wt.seatId, reason });
      retainedBranches.add(wt.branch);
    };
    const fail = (reason: string) => {
      failEntry(wt.path, wt.branch, wt.seatId, reason);
      retainedBranches.add(wt.branch);
    };
    const busy = keepPaths?.get(wt.path);
    if (busy) {
      fail(busy);
      continue;
    }
    if (fs.existsSync(wt.path)) {
      const dirty = await dirtyFiles(wt.path);
      if (dirty === null) {
        fail('无法确认工作树状态（git status 失败），待重试');
        continue;
      }
      if (dirty.size > 0) {
        keep('有未提交的改动，已保留');
        continue;
      }
      const headRes = await runGit(wt.path, ['rev-parse', '--verify', 'HEAD']);
      const head = headRes.stdout.trim();
      if (headRes.code !== 0 || !head) {
        fail('无法读取工作树 HEAD，待重试');
        continue;
      }
      const anc = await checkAncestor(head, targetHead);
      if (anc === 'error') {
        fail('无法确认工作树提交是否已合入（git merge-base 失败），待重试');
        continue;
      }
      if (anc === 'no') {
        keep('有未合入目标分支的提交，已保留');
        continue;
      }
      const userIgnored = await unregisteredIgnored(wt, runGit);
      if (userIgnored === null) {
        fail('无法确认被忽略的文件（git ls-files 失败），待重试');
        continue;
      }
      if (userIgnored.length > 0) {
        keep(`含被 .gitignore 忽略的非依赖文件（${userIgnored.slice(0, 3).join('、')}${userIgnored.length > 3 ? ' 等' : ''}），已保留`);
        continue;
      }
      const rm = await runGit(repoRoot, ['-c', 'status.showUntrackedFiles=all', 'worktree', 'remove', wt.path]);
      if (rm.code !== 0) {
        fail(`未移除：${(rm.stderr || rm.stdout).trim().slice(0, 200)}`);
        continue;
      }
    } else if (wt.seatId === null && wt.state !== 'merged' && leadUsesIntegrationWorktree(store, taskId)) {
      // Unmerged isolated worktree directory vanished externally before cleanup could verify it was clean:
      // keep the worktree record (do not mark `removed`) and retain its branch so unarchive cannot treat it as cleanly cleared.
      keep('独立工作树目录已缺失，未能确认无未合入改动，保留记录待确认');
      continue;
    }
    store.runtime.updateWorktree(wt.path, { state: 'removed' });
    report.removed.push(wt.path);
  }
  await runGit(repoRoot, ['worktree', 'prune']);

  const taskShort = shortOf(taskId, 8);
  const [refsOut, wtListOut] = await Promise.all([
    runGit(repoRoot, ['for-each-ref', '--format=%(refname:short) %(objectname)', `refs/heads/swarm/${taskShort}/`]),
    runGit(repoRoot, ['worktree', 'list', '--porcelain']),
  ]);
  if (refsOut.code !== 0) failEntry(repoRoot, '', null, `无法枚举任务分支（git for-each-ref exit ${refsOut.code}），待重试清理`);
  if (wtListOut.code !== 0) failEntry(repoRoot, '', null, `无法读取工作树列表（git worktree list exit ${wtListOut.code}），待重试清理`);
  if (refsOut.code === 0 && wtListOut.code === 0) {
    const checkedOut = new Set(
      wtListOut.stdout
        .split('\n')
        .filter((l) => l.startsWith('branch refs/heads/'))
        .map((l) => l.slice(18).trim()),
    );
    for (const line of refsOut.stdout
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)) {
      const [branch, sha] = line.split(' ');
      if (!branch || !sha || retainedBranches.has(branch) || checkedOut.has(branch)) continue;
      const bAnc = await checkAncestor(sha, targetHead);
      if (bAnc === 'error') {
        failEntry('' as AbsPath, branch, null, '无法确认分支是否已合入（git merge-base 失败），待重试');
        continue;
      }
      if (bAnc === 'no') {
        report.retained.push({ path: '' as AbsPath, branch, seatId: null, reason: '分支有未合入目标分支的提交，已保留' });
        continue;
      }
      if (await deleteBranchIfAt(repoRoot, branch, sha)) report.deletedBranches.push(branch);
      else failEntry('' as AbsPath, branch, null, '分支在检查后被移动或删除失败，待重试');
    }
  }
  for (const d of new Set(all.map((w) => path.dirname(w.path)))) {
    try {
      if (fs.existsSync(d) && fs.readdirSync(d).length === 0) fs.rmdirSync(d);
    } catch {
      /* best effort */
    }
  }
  if (report.removed.some((p) => store.runtime.worktreeByPath(p)?.seatId === null)) {
    store.tasks.updateTask(taskId, { integrationBranch: null }, now());
  }
  return report;
}
