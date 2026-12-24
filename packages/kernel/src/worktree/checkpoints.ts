import fs from 'node:fs/promises';
import path from 'node:path';
import type { SeatId, TaskId, WorktreeInfo } from '@swarmide/shared';
import { KernelError } from '../errors';
import { indexGit, withCaptureIndex, withIsolatedIndex } from './checkpoint-index';
import { hasStagedLocalPaths } from './delivery-paths';
import { gitExec, gitOrThrow } from './git';

const GIT_ID = ['-c', 'user.name=SwarmIDE Kernel', '-c', 'user.email=kernel@swarmide.local', '-c', 'commit.gpgSign=false'];
const LOCAL_CREDENTIALS = [
  '.env',
  '.env.*',
  '.netrc',
  '.git-credentials',
  '.npmrc',
  '.pypirc',
  '.ssh/**',
  '.aws/**',
  '.gnupg/**',
  '.kube/**',
  '.config/gh/**',
  '.codex/auth.json',
  '.claude/.credentials.json',
  'id_rsa',
  'id_ed25519',
].map((pattern) => `**/${pattern}`);
const credentialPaths = LOCAL_CREDENTIALS.map((pattern) => `:(glob)${pattern}`);

/** Same credential patterns checkpoints refuse to capture; reused when observing untracked files. */
export const isLocalCredentialPath = (rel: string): boolean => LOCAL_CREDENTIALS.some((pattern) => path.matchesGlob(rel, pattern));
const excludedPaths = LOCAL_CREDENTIALS.map((pattern) => `:(glob,exclude)${pattern}`);

export interface GitCheckpoint {
  head: string;
  indexTree: string;
  worktreeTree: string;
}

export function checkpointRef(taskId: TaskId, seatId: SeatId, turnKey: string, phase: string): string {
  return `refs/swarmide/checkpoints/${taskId}/${seatId}/${turnKey}/${phase}`;
}

export async function assertManagedCheckout(wt: WorktreeInfo, projectDir: string): Promise<string> {
  const [directory, root, project, top, branch] = await Promise.all([
    fs.realpath(wt.path),
    fs.realpath(wt.repoRoot),
    fs.realpath(projectDir),
    gitOrThrow(wt.path, ['rev-parse', '--show-toplevel']),
    gitExec(wt.path, ['symbolic-ref', '--quiet', 'HEAD']),
  ]);
  if (
    directory === root ||
    directory === project ||
    directory !== (await fs.realpath(top.trim())) ||
    branch.stdout.trim() !== `refs/heads/${wt.branch}`
  ) {
    throw new KernelError('conflict', '当前目录不是此任务登记的独立 Git 工作树');
  }
  return (await gitOrThrow(wt.path, ['rev-parse', '--verify', 'HEAD'])).trim();
}

/** `localPaths`: files the kernel copied in; they are captured only where HEAD already tracks them. */
export async function captureCheckpoint(
  dir: string,
  ref: string,
  head: string,
  localPaths: readonly string[] = [],
): Promise<GitCheckpoint> {
  const [indexPath, commonDir] = (
    await gitOrThrow(dir, ['rev-parse', '--path-format=absolute', '--git-path', 'index', '--git-common-dir'])
  ).split('\n');
  if (!indexPath || !commonDir) throw new Error('无法定位 Git 索引');
  if (await hasStagedLocalPaths(dir, head, localPaths)) throw new KernelError('conflict', '暂存区包含从主目录带入的本地文件');
  const indexTree = await withIsolatedIndex(async (env, index) => {
    await fs.copyFile(indexPath, index);
    const stagedCredentials = await gitExec(dir, ['diff', '--cached', '--quiet', head, '--', ...credentialPaths], undefined, { env });
    if (stagedCredentials.code !== 0) throw new KernelError('conflict', '暂存区包含本机配置或无法确认暂存状态');
    return (await indexGit(dir, env, ['write-tree'])).trim();
  });
  return withCaptureIndex(dir, commonDir, indexTree, async (env) => {
    // Only index-tracked paths are eligible. Local files can contain credentials
    // under arbitrary names, regardless of whether Git ignores them.
    await indexGit(dir, env, ['add', '--update', '--', '.', ...excludedPaths]);
    const worktreeTree = (await indexGit(dir, env, ['write-tree'])).trim();
    const lostTrackedPaths =
      indexTree !== worktreeTree &&
      (await gitExec(dir, ['diff', '--quiet', '--diff-filter=D', '--no-renames', indexTree, worktreeTree])).code !== 0;
    const indexCommit = (
      await gitOrThrow(dir, [...GIT_ID, 'commit-tree', indexTree, '-p', head, '-m', 'SwarmIDE checkpoint index'])
    ).trim();
    const snapshot = (
      await gitOrThrow(dir, [...GIT_ID, 'commit-tree', worktreeTree, '-p', head, '-p', indexCommit, '-m', 'SwarmIDE checkpoint worktree'])
    ).trim();
    await gitOrThrow(dir, ['update-ref', ref, snapshot, '']);
    return { result: { head, indexTree, worktreeTree }, lostTrackedPaths };
  });
}

export async function readCheckpoint(repo: string, ref: string): Promise<GitCheckpoint> {
  const resolved = await gitExec(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (resolved.code !== 0) throw new KernelError('not_found', '此回合的 Git 检查点已不可用');
  const sha = resolved.stdout.trim();
  const [head, indexTree, worktreeTree] = (await gitOrThrow(repo, ['rev-parse', `${sha}^1`, `${sha}^2^{tree}`, `${sha}^{tree}`]))
    .trim()
    .split('\n');
  if (!head || !indexTree || !worktreeTree) throw new KernelError('conflict', '无法解析此回合的 Git 检查点');
  return { head, indexTree, worktreeTree };
}

export async function readCheckpointBaseline(repo: string, ref: string): Promise<GitCheckpoint> {
  const head = (await gitOrThrow(repo, ['rev-parse', '--verify', `${ref}^{commit}`])).trim();
  const tree = (await gitOrThrow(repo, ['rev-parse', `${head}^{tree}`])).trim();
  return { head, indexTree: tree, worktreeTree: tree };
}

const lstatOrNull = (p: string) =>
  fs.lstat(p).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    throw err;
  });
const existsPath = (p: string) =>
  fs.stat(p).then(
    () => true,
    (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return false;
      throw err;
    },
  );

async function assertSafeCheckout(dir: string, from: GitCheckpoint, to: GitCheckpoint, env: NodeJS.ProcessEnv): Promise<void> {
  const diff = await gitOrThrow(dir, [
    'diff',
    '--raw',
    '--no-renames',
    '--ignore-submodules=none',
    '-z',
    from.worktreeTree,
    to.worktreeTree,
  ]);
  const added = new Set<string>();
  const normalize = (name: string) => name.replace(/\/$/, '').normalize('NFC').toLowerCase();
  const fields = diff.split('\0');
  for (let i = 0; i + 1 < fields.length - 1; i += 2) {
    const [oldMode, newMode] = fields[i]!.slice(1).split(' '),
      file = fields[i + 1]!;
    if (oldMode === '000000' || (oldMode !== newMode && newMode !== '000000')) added.add(normalize(file));
    if (oldMode === '160000' || newMode === '160000') {
      const directory = path.join(dir, file);
      if ((await lstatOrNull(directory))?.isDirectory() && (await lstatOrNull(path.join(directory, '.git')))) {
        throw new KernelError('conflict', '检查点会变更已检出的嵌套仓库或子模块，请保留改动回退或分叉');
      }
    }
  }
  if (added.size === 0) return;
  const others = await indexGit(dir, env, ['ls-files', '--others', '--directory', '--no-empty-directory', '-z']);
  const parents = new Set<string>();
  for (const name of added)
    for (let end = name.lastIndexOf('/'); end !== -1; end = name.lastIndexOf('/', end - 1)) parents.add(name.slice(0, end));
  for (const file of others.split('\0').filter(Boolean)) {
    const other = normalize(file);
    if (parents.has(other) || added.has(other)) throw new KernelError('conflict', '检查点与工作树中的本地文件冲突，文件未改动');
    for (let end = other.lastIndexOf('/'); end !== -1; end = other.lastIndexOf('/', end - 1)) {
      if (added.has(other.slice(0, end))) throw new KernelError('conflict', '检查点与工作树中的本地文件冲突，文件未改动');
    }
  }
}

export async function restoreCheckpoint(wt: WorktreeInfo, from: GitCheckpoint, to: GitCheckpoint, recoveryRef: string): Promise<void> {
  const { path: dir, branch } = wt;
  const gitDir = (await gitOrThrow(dir, ['rev-parse', '--absolute-git-dir'])).trim();
  const inProgress = await Promise.all(
    ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-apply', 'rebase-merge', 'sequencer'].map((name) =>
      existsPath(path.join(gitDir, name)),
    ),
  );
  if (inProgress.some(Boolean)) throw new KernelError('conflict', '请先结束该工作树正在进行的 Git 操作');
  if ((await gitExec(dir, ['diff', '--quiet', from.worktreeTree, to.worktreeTree, '--', ...credentialPaths])).code !== 0) {
    throw new KernelError('conflict', '检查点涉及本机配置路径，无法安全还原文件');
  }

  await withIsolatedIndex(async (env) => {
    const read = (...args: string[]) => indexGit(dir, env, ['read-tree', ...args]);
    await read(from.worktreeTree);
    await assertSafeCheckout(dir, from, to, env);
    await indexGit(dir, env, ['add', '--update', '--', '.', ...excludedPaths]);
    if ((await indexGit(dir, env, ['write-tree'])).trim() !== from.worktreeTree)
      throw new KernelError('conflict', '工作树内容已变化，请重试回退');
    const checkout = ['-m', '-u', '--no-recurse-submodules', from.worktreeTree, to.worktreeTree];
    try {
      await read('-n', ...checkout);
    } catch {
      throw new KernelError('conflict', '检查点与工作树中的本地文件冲突，文件未改动');
    }
    let indexUpdated = false;
    try {
      try {
        await read(...checkout);
      } catch {
        if (await revertFiles(dir, env, from, to)) throw new KernelError('conflict', '还原文件失败，工作树已恢复原状');
        throw new KernelError('conflict', `还原文件中断且未能完全复原，还原前的状态保存在 ${recoveryRef}`);
      }
      await gitOrThrow(dir, ['read-tree', to.indexTree]);
      indexUpdated = true;
      if (from.head !== to.head) await gitOrThrow(dir, ['update-ref', `refs/heads/${branch}`, to.head, from.head]);
    } catch (err) {
      if (err instanceof KernelError) throw err;
      if (indexUpdated) await gitOrThrow(dir, ['read-tree', from.indexTree]).catch(() => undefined);
      await revertFiles(dir, env, from, to);
      throw err;
    }
  });
}

/** Entry at `file` when every parent below `dir` is a real directory; otherwise null. */
async function writtenEntry(dir: string, file: string) {
  const parts = file.split('/');
  let current = dir;
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]!);
    const info = await lstatOrNull(current);
    if (!info) return null;
    if (i === parts.length - 1) return info;
    if (!info.isDirectory()) return null;
  }
  return null;
}

/**
 * Returns paths changed between two checkpoints to their `from` content.
 * Only those paths are touched; other local files and credential paths stay as they are.
 */
async function revertFiles(dir: string, env: NodeJS.ProcessEnv, from: GitCheckpoint, to: GitCheckpoint): Promise<boolean> {
  try {
    const fields = (await gitOrThrow(dir, ['diff', '--raw', '--no-renames', '-z', from.worktreeTree, to.worktreeTree])).split('\0');
    const added: string[] = [];
    const changed = new Set<string>();
    for (let i = 0; i + 1 < fields.length - 1; i += 2) {
      if (fields[i]!.slice(1).startsWith('000000')) added.push(fields[i + 1]!);
      else changed.add(fields[i + 1]!);
    }
    // Paths only present in `to` were checked absent before restoring, so whatever
    // is there now came from the restore. A path reached through a symlink was
    // not written by Git and may point at unrelated local files, so it is skipped.
    for (const file of added.sort((a, b) => b.length - a.length)) {
      const target = await writtenEntry(dir, file);
      if (!target) continue;
      if (target.isDirectory()) await fs.rmdir(path.join(dir, file)).catch(() => undefined);
      else await fs.unlink(path.join(dir, file));
      for (let parent = path.dirname(file); parent !== '.'; parent = path.dirname(parent)) {
        if (
          !(await fs.rmdir(path.join(dir, parent)).then(
            () => true,
            () => false,
          ))
        )
          break;
      }
    }
    await indexGit(dir, env, ['read-tree', from.worktreeTree]);
    // Exit status reports stale entries, which diff-files lists next.
    await indexGit(dir, env, ['update-index', '-q', '--ignore-submodules', '--refresh']).catch(() => undefined);
    const modified = (await indexGit(dir, env, ['diff-files', '--name-only', '--ignore-submodules', '-z']))
      .split('\0')
      .filter((file) => changed.has(file));
    for (let offset = 0; offset < modified.length; offset += 256) {
      await indexGit(dir, env, ['checkout-index', '-f', '--', ...modified.slice(offset, offset + 256)]);
    }
    return true;
  } catch {
    return false;
  }
}

export async function forkCheckpointBase(repo: string, checkpoint: GitCheckpoint): Promise<string> {
  const headTree = (await gitOrThrow(repo, ['rev-parse', `${checkpoint.head}^{tree}`])).trim();
  if (headTree === checkpoint.worktreeTree) return checkpoint.head;
  return (
    await gitOrThrow(repo, [
      ...GIT_ID,
      'commit-tree',
      checkpoint.worktreeTree,
      '-p',
      checkpoint.head,
      '-m',
      'Start task from SwarmIDE checkpoint',
    ])
  ).trim();
}
