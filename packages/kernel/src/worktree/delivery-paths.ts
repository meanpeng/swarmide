/**
 * Keeps kernel-provided local files (copied configuration, unignored output of the initialization command) out of
 * member deliveries. `.gitignore` alone is not enough: a member may edit it or run `git add -f`. A path that HEAD
 * already tracks is ordinary project content and is delivered as usual.
 */
import type { AbsPath } from '@swarmide/shared';
import { KernelError } from '../errors';
import { gitExec, gitOrThrow } from './git';

const literal = (paths: readonly string[]) => paths.map((p) => `:(top,literal)${p}`);
const everythingBut = (paths: readonly string[]) => [':(top)', ...paths.map((p) => `:(top,exclude,literal)${p}`)];
const STATUS = ['status', '--porcelain', '--untracked-files=all'];

/** `git status` of what may be delivered. */
export async function deliveryStatus(dir: AbsPath, local: readonly string[]): Promise<string> {
  if (local.length === 0) return gitOrThrow(dir, STATUS);
  const [rest, tracked] = await Promise.all([
    gitOrThrow(dir, [...STATUS, '--', ...everythingBut(local)]),
    gitOrThrow(dir, ['status', '--porcelain', '--untracked-files=no', '--', ...literal(local)]),
  ]);
  return rest + tracked;
}

/** Drops local files a member staged. */
export async function unstageLocalPaths(dir: AbsPath, local: readonly string[]): Promise<void> {
  if (local.length > 0) await gitOrThrow(dir, ['reset', '--quiet', 'HEAD', '--', ...literal(local)]);
}

export async function stageDelivery(dir: AbsPath, local: readonly string[]): Promise<void> {
  if (local.length === 0) {
    await gitOrThrow(dir, ['add', '-A']);
    return;
  }
  // `git add -A` with an exclude pathspec fails when the excluded path is ignored, so new files are listed first.
  await gitOrThrow(dir, ['add', '--update', '--', ...everythingBut(local)]);
  const fresh = await gitOrThrow(dir, ['ls-files', '--others', '--exclude-standard', '-z', '--', ...everythingBut(local)]);
  if (fresh)
    await gitOrThrow(dir, ['--literal-pathspecs', 'add', '--pathspec-from-file=-', '--pathspec-file-nul'], undefined, { input: fresh });
  // Only paths HEAD tracks are left in the index here (see `unstageLocalPaths`).
  const tracked = (await gitOrThrow(dir, ['ls-files', '-z', '--', ...literal(local)])).split('\0').filter(Boolean);
  if (tracked.length > 0) await gitOrThrow(dir, ['add', '--update', '--', ...literal(tracked)]);
}

/** Refuses a branch whose own commits (not those already in `base`) contain a local file. */
export async function assertNoLocalCommits(dir: AbsPath, base: string, local: readonly string[]): Promise<void> {
  if (local.length === 0) return;
  // A file the base tracks is project content even when the user also listed it, so only other files count.
  const known = new Set(
    (await gitOrThrow(dir, ['ls-tree', '-r', '-z', '--full-tree', '--name-only', base, '--', ...local])).split('\0').filter(Boolean),
  );
  const [history, tree] = await Promise.all([
    gitOrThrow(dir, ['log', '--full-history', '--format=', '--name-only', '-z', '--no-renames', `${base}..HEAD`, '--', ...literal(local)]),
    gitOrThrow(dir, ['ls-tree', '-r', '-z', '--full-tree', '--name-only', 'HEAD', '--', ...local]),
  ]);
  const leaked = [...new Set([...history.split('\0'), ...tree.split('\0')].map((f) => f.trim()).filter((f) => f && !known.has(f)))];
  if (leaked.length === 0) return;
  throw new KernelError(
    'conflict',
    `成员自己的提交里含有从主目录带入或初始化生成的本地文件（${leaked.slice(0, 3).join('、')}），可能带有密钥，已拒绝提交与提审。` +
      `请用 git reset --soft ${base.slice(0, 12)} 撤回这些提交，把上述文件移出暂存区后重新提审。`,
  );
}

/** Whether the index holds a local file HEAD does not have (or a changed copy of it). */
export async function hasStagedLocalPaths(dir: AbsPath, head: string, local: readonly string[]): Promise<boolean> {
  return local.length > 0 && (await gitExec(dir, ['diff', '--cached', '--quiet', head, '--', ...literal(local)])).code !== 0;
}

export interface WorktreeListing {
  ignored: Set<string>;
  untracked: Set<string>;
  tracked: Set<string>;
}

/** What differs from HEAD, with fully ignored or untracked directories collapsed to one entry. */
export async function listWorktree(dir: AbsPath): Promise<WorktreeListing> {
  const lines = async (args: string[]) => new Set((await gitOrThrow(dir, args)).split('\0').filter(Boolean));
  const others = ['ls-files', '--others', '--exclude-standard', '--directory', '--no-empty-directory', '-z'];
  const [ignored, untracked, tracked] = await Promise.all([
    lines([...others, '--ignored']),
    lines(others),
    lines(['diff', '--name-only', '-z', 'HEAD']),
  ]);
  return { ignored, untracked, tracked };
}
