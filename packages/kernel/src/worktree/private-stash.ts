import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AbsPath } from '@swarmide/shared';
import { newId } from '../util/ids';
import { gitEnv, gitExec, type GitResult } from './git';
import { hashWorkingTreeFile } from './workspace';

const GIT_ID = ['-c', 'user.name=SwarmIDE Kernel', '-c', 'user.email=kernel@swarmide.local'];
const GIT_RAW_BYTES = ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false'];
export type GitExecFn = (
  cwd: string,
  args: string[],
  timeoutMs?: number,
  options?: { env?: NodeJS.ProcessEnv; input?: string | Buffer },
) => Promise<GitResult>;

export const mergeStashRef = (intentId: string): string => `refs/swarmide/merge-stash/${intentId}`;
export const syncStashRef = (syncId: string): string => `refs/swarmide/sync-stash/${syncId}`;

export async function readPrivateStashSha(dir: AbsPath, ref: string, runGit: GitExecFn = gitExec): Promise<string | null> {
  const res = await runGit(dir, ['rev-parse', '--verify', '--quiet', ref]);
  const sha = res.code === 0 ? res.stdout.trim() : '';
  return sha || null;
}

function findPathPrefixCollisions(untracked: string[], protectedPaths: Set<string>): string[] {
  if (untracked.length === 0 || protectedPaths.size === 0) return [];
  const collisions: string[] = [];
  const arr = [...protectedPaths];
  for (const raw of untracked) {
    const u = raw.replace(/\/+$/, '');
    if (!u) continue;
    const hit = protectedPaths.has(u) || arr.some((t) => u.startsWith(`${t}/`) || t.startsWith(`${u}/`));
    if (hit) collisions.push(u);
  }
  return collisions;
}

export interface CapturedUntrackedFile {
  relPath: string;
  digest: string;
}

export interface CreatePrivateStashResult {
  ok: boolean;
  sha: string | null;
  ref: string;
  capturedUntracked: CapturedUntrackedFile[];
  collidingPaths: string[];
  err: string;
}

/**
 * Create a genuine Git stash commit pinned under an isolated private ref (`refs/swarmide/...`)
 * WITHOUT ever touching the shared `refs/stash` stack.
 *
 * Non-colliding untracked files are left completely untouched on disk (never snapshotted or deleted).
 * Only untracked files colliding (exact or parent/child prefix) with HEAD/index/incoming paths are
 * snapshotted into the 3rd parent with raw-byte fidelity and an exact pre-capture content digest.
 */
export async function createPrivateStash(
  dir: AbsPath,
  ref: string,
  msg: string,
  opts: { incomingPaths?: readonly string[]; runGit?: GitExecFn } = {},
): Promise<CreatePrivateStashResult> {
  const runGit = opts.runGit ?? gitExec;
  const fail = (err: string, collidingPaths: string[] = []): CreatePrivateStashResult => ({
    ok: false,
    sha: null,
    ref,
    capturedUntracked: [],
    collidingPaths,
    err,
  });

  const [headRes, idxPathRes, headTreeRes, indexListRes, untrackedRes, ignoredRes] = await Promise.all([
    runGit(dir, ['rev-parse', '--verify', 'HEAD']),
    runGit(dir, ['rev-parse', '--path-format=absolute', '--git-path', 'index']),
    runGit(dir, ['ls-tree', '-r', '-z', '--name-only', 'HEAD']),
    runGit(dir, ['ls-files', '-z']),
    runGit(dir, ['ls-files', '-z', '--others', '--exclude-standard']),
    runGit(dir, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard']),
  ]);
  if (headRes.code !== 0 || !headRes.stdout.trim()) return fail('无法读取 HEAD 提交');
  if (idxPathRes.code !== 0 || !idxPathRes.stdout.trim()) return fail('无法定位 Git index 路径');
  if (headTreeRes.code !== 0 || indexListRes.code !== 0 || untrackedRes.code !== 0 || ignoredRes.code !== 0) {
    return fail('无法枚举工作区路径状态');
  }

  const head = headRes.stdout.trim();
  const realIndex = idxPathRes.stdout.trim();
  const trackedSet = new Set<string>([
    ...headTreeRes.stdout.split('\0').filter(Boolean),
    ...indexListRes.stdout.split('\0').filter(Boolean),
    ...(opts.incomingPaths ?? []),
  ]);
  const rawUntracked = untrackedRes.stdout.split('\0').filter(Boolean);
  const ignoredPaths = ignoredRes.stdout.split('\0').filter(Boolean);

  // Nested Git repositories appear with a trailing '/' in `ls-files --others` and cannot be captured by `update-index`.
  const nestedRepos = rawUntracked.filter((p) => p.endsWith('/'));
  const regularUntracked = rawUntracked.filter((p) => !p.endsWith('/'));

  const blocked = findPathPrefixCollisions([...ignoredPaths, ...nestedRepos], trackedSet);
  if (blocked.length > 0) {
    return fail(`工作区存在与已跟踪路径冲突的忽略文件或嵌套仓库（${blocked.slice(0, 3).join(', ')}），请先处理后再继续`, blocked);
  }

  // Only capture untracked files that actually collide with HEAD/index/incoming paths;
  // leave all unrelated untracked files untouched on disk throughout merge/sync!
  const collidingUntracked = findPathPrefixCollisions(regularUntracked, trackedSet);
  const root = path.resolve(dir);

  // 1. Index commit (parent = HEAD)
  const iTreeRes = await runGit(dir, ['write-tree']);
  if (iTreeRes.code !== 0 || !iTreeRes.stdout.trim())
    return fail(`git write-tree 失败：${(iTreeRes.stderr || iTreeRes.stdout).trim().slice(0, 200)}`);
  const iCommitRes = await runGit(dir, [
    ...GIT_ID,
    'commit-tree',
    iTreeRes.stdout.trim(),
    '-p',
    head,
    '-m',
    `index on ${head.slice(0, 7)}`,
  ]);
  if (iCommitRes.code !== 0 || !iCommitRes.stdout.trim())
    return fail(`创建 index 暂存对象失败：${(iCommitRes.stderr || iCommitRes.stdout).trim().slice(0, 200)}`);
  const iCommit = iCommitRes.stdout.trim();

  // 2. Optional 3rd parent: ONLY colliding untracked files, verified with exact pre/post-capture digests
  let uCommit: string | null = null;
  const capturedUntracked: CapturedUntrackedFile[] = [];
  if (collidingUntracked.length > 0) {
    const preDigests = collidingUntracked.map((relPath) => ({
      relPath,
      digest: hashWorkingTreeFile(path.resolve(root, relPath)),
    }));
    const uIdx = path.join(os.tmpdir(), `swarmide-stash-u-${newId('idx')}`);
    const uEnv = { ...gitEnv(), GIT_INDEX_FILE: uIdx };
    try {
      const addRes = await runGit(dir, [...GIT_RAW_BYTES, 'update-index', '--add', '-z', '--stdin'], 30_000, {
        env: uEnv,
        input: `${collidingUntracked.join('\0')}\0`,
      });
      if (addRes.code !== 0) return fail(`暂存碰撞未跟踪文件失败：${(addRes.stderr || addRes.stdout).trim().slice(0, 200)}`);
      // Confirm no colliding file changed on disk while git update-index was reading it.
      const drifted = preDigests.filter((f) => hashWorkingTreeFile(path.resolve(root, f.relPath)) !== f.digest).map((f) => f.relPath);
      if (drifted.length > 0) return fail(`未跟踪文件在暂存期间发生变更（${drifted.slice(0, 3).join(', ')}），已中止操作`, drifted);
      const uTreeRes = await runGit(dir, ['write-tree'], 30_000, { env: uEnv });
      if (uTreeRes.code !== 0 || !uTreeRes.stdout.trim())
        return fail(`写入未跟踪文件树失败：${(uTreeRes.stderr || uTreeRes.stdout).trim().slice(0, 200)}`);
      const uCommitRes = await runGit(dir, [
        ...GIT_ID,
        'commit-tree',
        uTreeRes.stdout.trim(),
        '-m',
        `untracked files on ${head.slice(0, 7)}`,
      ]);
      if (uCommitRes.code !== 0 || !uCommitRes.stdout.trim())
        return fail(`创建未跟踪文件暂存对象失败：${(uCommitRes.stderr || uCommitRes.stdout).trim().slice(0, 200)}`);
      uCommit = uCommitRes.stdout.trim();
      capturedUntracked.push(...preDigests);
    } finally {
      try {
        fs.rmSync(uIdx, { force: true });
      } catch {
        /* ignore */
      }
    }
  }

  // 3. Working-tree tree (copy real index to isolated temp index and `git add -u` tracked changes)
  const wIdx = path.join(os.tmpdir(), `swarmide-stash-w-${newId('idx')}`);
  const wEnv = { ...gitEnv(), GIT_INDEX_FILE: wIdx };
  let wTree = '';
  try {
    if (fs.existsSync(realIndex)) fs.copyFileSync(realIndex, wIdx);
    const updRes = await runGit(dir, ['add', '-u'], 30_000, { env: wEnv });
    if (updRes.code !== 0) return fail(`暂存工作区跟踪改动失败：${(updRes.stderr || updRes.stdout).trim().slice(0, 200)}`);
    const wTreeRes = await runGit(dir, ['write-tree'], 30_000, { env: wEnv });
    if (wTreeRes.code !== 0 || !wTreeRes.stdout.trim())
      return fail(`写入工作区树失败：${(wTreeRes.stderr || wTreeRes.stdout).trim().slice(0, 200)}`);
    wTree = wTreeRes.stdout.trim();
  } finally {
    try {
      fs.rmSync(wIdx, { force: true });
    } catch {
      /* ignore */
    }
  }

  // 4. Assemble stash commit and pin to isolated private ref
  const parents = ['-p', head, '-p', iCommit, ...(uCommit ? ['-p', uCommit] : [])];
  const wCommitRes = await runGit(dir, [...GIT_ID, 'commit-tree', wTree, ...parents, '-m', msg]);
  const sha = wCommitRes.code === 0 ? wCommitRes.stdout.trim() : '';
  if (wCommitRes.code !== 0 || !sha) return fail(`创建私有暂存提交失败：${(wCommitRes.stderr || wCommitRes.stdout).trim().slice(0, 200)}`);

  const pinRes = await runGit(dir, ['update-ref', ref, sha]);
  if (pinRes.code !== 0) return fail(`固定私有暂存引用失败：${(pinRes.stderr || pinRes.stdout).trim().slice(0, 200)}`);

  return { ok: true, sha, ref, capturedUntracked, collidingPaths: [], err: '' };
}

export interface CleanWorktreeResult {
  ok: boolean;
  mutated: boolean;
  driftedPaths: string[];
  err: string;
}

/**
 * Synchronously verify every captured colliding untracked file STILL matches its snapshotted digest
 * immediately before deleting it, then reset tracked files to HEAD.
 * If ANY captured file changed since capture, aborts with `mutated: false` (zero deletions, zero reset).
 */
export async function cleanWorktreeAfterPrivateStash(
  dir: AbsPath,
  capturedUntracked: readonly CapturedUntrackedFile[],
  runGit: GitExecFn = gitExec,
): Promise<CleanWorktreeResult> {
  const root = path.resolve(dir);
  // 1. Synchronous digest verification of ALL captured files BEFORE any deletion or reset!
  const driftedPaths: string[] = [];
  for (const { relPath, digest } of capturedUntracked) {
    const abs = path.resolve(root, relPath);
    if (abs === root || !abs.startsWith(root + path.sep)) continue;
    if (hashWorkingTreeFile(abs) !== digest) driftedPaths.push(relPath);
  }
  if (driftedPaths.length > 0) {
    return {
      ok: false,
      mutated: false,
      driftedPaths,
      err: `未跟踪文件在暂存后发生变更（${driftedPaths.slice(0, 3).join(', ')}），已中止清理以保留最新内容`,
    };
  }

  // 2. Delete verified captured files synchronously (zero awaits after digest check) and prune empty parent dirs.
  let mutated = false;
  for (const { relPath } of capturedUntracked) {
    const abs = path.resolve(root, relPath);
    if (abs === root || !abs.startsWith(root + path.sep)) continue;
    try {
      fs.rmSync(abs, { force: true });
      mutated = true;
    } catch {
      /* ignore */
    }
    let parent = path.dirname(abs);
    while (parent !== root && parent.startsWith(root + path.sep)) {
      try {
        if (fs.readdirSync(parent).length === 0) fs.rmdirSync(parent);
        else break;
      } catch {
        break;
      }
      parent = path.dirname(parent);
    }
  }
  const reset = await runGit(dir, ['reset', '--hard', 'HEAD']);
  return reset.code === 0
    ? { ok: true, mutated: true, driftedPaths: [], err: '' }
    : {
        ok: false,
        mutated: mutated || true,
        driftedPaths: [],
        err: (reset.stderr || reset.stdout).trim().slice(0, 200) || 'git reset --hard HEAD 失败',
      };
}

/** Apply a private stash strictly by its immutable commit SHA (never touches `refs/stash` or `stash@{n}`). */
export async function applyPrivateStash(
  dir: AbsPath,
  sha: string,
  allowFallback = false,
  runGit: GitExecFn = gitExec,
): Promise<{ ok: boolean; conflictFiles: string[]; err: string }> {
  let res = await runGit(dir, [...GIT_RAW_BYTES, 'stash', 'apply', '--index', sha]);
  if (res.code !== 0 && allowFallback) res = await runGit(dir, [...GIT_RAW_BYTES, 'stash', 'apply', sha]);
  if (res.code === 0) return { ok: true, conflictFiles: [], err: '' };
  const unmerged = (await runGit(dir, ['diff', '--name-only', '--diff-filter=U'])).stdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  return { ok: false, conflictFiles: unmerged, err: (res.stderr || res.stdout).trim().slice(0, 300) };
}

/** Atomically CAS-delete only our private stash ref when it still points to `sha`. */
export async function deletePrivateStashRef(dir: AbsPath, ref: string, sha: string, runGit: GitExecFn = gitExec): Promise<boolean> {
  return (await runGit(dir, ['update-ref', '-d', ref, sha])).code === 0;
}

/** Roll back HEAD to `fallbackHead` and restore the private stash by immutable SHA. */
export async function restorePrivateStashOnFailure(
  dir: AbsPath,
  fallbackHead: string,
  ref: string,
  sha: string,
  runGit: GitExecFn = gitExec,
): Promise<boolean> {
  const reset = await runGit(dir, ['reset', '--hard', fallbackHead]);
  if (reset.code !== 0) return false;
  const applied = await applyPrivateStash(dir, sha, true, runGit);
  if (!applied.ok) return false;
  await deletePrivateStashRef(dir, ref, sha, runGit);
  return true;
}

/** Stash dirty seat worktree into a private ref, merge `intHead`, and restore without ever touching `refs/stash`. */
export async function syncWorktreeWithPrivateStash(params: {
  seatPath: AbsPath;
  seatHead: string;
  intHead: string;
  intBranch: string;
  seatBranch: string;
  ff: boolean;
  ref: string;
  msg: string;
  unmergedFiles: (dir: AbsPath) => Promise<string[]>;
}): Promise<{ ok: true; stashed: true } | { ok: false; kind: 'skipped' | 'conflict'; conflictFiles: string[]; reason: string }> {
  const { seatPath, seatHead, intHead, intBranch, seatBranch, ff, ref, msg, unmergedFiles } = params;
  const incomingRes = await gitExec(seatPath, ['diff', '--name-only', '-z', `${seatHead}..${intHead}`]);
  const incomingPaths = incomingRes.code === 0 ? incomingRes.stdout.split('\0').filter(Boolean) : [];
  const s = await createPrivateStash(seatPath, ref, msg, { incomingPaths });
  if (!s.ok || !s.sha) return { ok: false, kind: 'skipped', conflictFiles: s.collidingPaths, reason: `无法安全暂存未提交改动：${s.err}` };
  const cleaned = await cleanWorktreeAfterPrivateStash(seatPath, s.capturedUntracked);
  if (!cleaned.ok) {
    if (cleaned.mutated) await restorePrivateStashOnFailure(seatPath, seatHead, ref, s.sha);
    else await deletePrivateStashRef(seatPath, ref, s.sha);
    return { ok: false, kind: 'skipped', conflictFiles: cleaned.driftedPaths, reason: `无法清理同步工作区：${cleaned.err}` };
  }
  const res = await gitExec(
    seatPath,
    ff ? ['merge', '--ff-only', intHead] : [...GIT_ID, 'merge', '--no-ff', intHead, '-m', `Sync ${intBranch} into ${seatBranch}`],
  );
  if (res.code !== 0) {
    const conflictFiles = await unmergedFiles(seatPath);
    if ((await gitExec(seatPath, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'])).code === 0)
      await gitExec(seatPath, ['merge', '--abort']);
    const applied = await applyPrivateStash(seatPath, s.sha, true);
    if (applied.ok) await deletePrivateStashRef(seatPath, ref, s.sha);
    return { ok: false, kind: 'conflict', conflictFiles, reason: (res.stderr || res.stdout).trim().slice(0, 300) || '' };
  }
  const applied = await applyPrivateStash(seatPath, s.sha, false);
  if (!applied.ok) {
    await restorePrivateStashOnFailure(seatPath, seatHead, ref, s.sha);
    return {
      ok: false,
      kind: 'conflict',
      conflictFiles: applied.conflictFiles,
      reason: `暂存改动恢复时与集成分支冲突，已无损回滚至同步前状态${applied.err ? `（${applied.err}）` : ''}`,
    };
  }
  await deletePrivateStashRef(seatPath, ref, s.sha);
  return { ok: true, stashed: true };
}
