import { existsSync, realpathSync } from 'node:fs';
import { redact } from './remote';
import type { Store } from '../db/store';
import { KernelError } from '../errors';
import type { KeyedMutex } from '../util/emitter';
import { gitExec, gitOrThrow, PATCH_LIMIT, truncatePatch } from './git';

export async function localBranches(dir: string) {
  return (await gitOrThrow(dir, ['for-each-ref', '--format=%(refname:strip=2)', 'refs/heads/'])).split('\n').filter(Boolean);
}

export async function changeBranch(store: Store, mutex: KeyedMutex, dir: string, change: { branch: string; create: boolean } | null) {
  const root = realpathSync((await gitOrThrow(dir, ['rev-parse', '--show-toplevel'])).trimEnd());
  const mergeHead = (await gitOrThrow(root, ['rev-parse', '--path-format=absolute', '--git-path', 'MERGE_HEAD'])).trimEnd();
  if (existsSync(mergeHead)) throw new KernelError('conflict', '项目正在合入');
  if (change) {
    const name = change.branch;
    if (
      !name ||
      name.startsWith('-') ||
      name.includes('\0') ||
      name === 'HEAD' ||
      (await gitExec(root, ['check-ref-format', 'refs/heads/' + name])).code !== 0
    )
      throw new KernelError('bad_request', '分支名无效');
    if (!change.create && !(await localBranches(root)).includes(name)) throw new KernelError('not_found', '本地分支不存在');
  }
  if (mutex.busy(root)) throw new KernelError('conflict', '仓库正在合入或处理其他操作，请稍后再试');
  return mutex.run(root, async () => {
    if (store.runtime.listMergeIntentsByState('pending').some((i) => i.repoRoot === root))
      throw new KernelError('conflict', '项目正在合入');
    for (const task of store.tasks.listTasks(false)) {
      const ext = store.tasks.taskExt(task.id);
      if (ext.repoRoot !== root && task.projectDir !== root) continue;
      if (store.tasks.listSeats(task.id).some((s) => ['running', 'awaiting_approval', 'queued'].includes(s.runtime)))
        throw new KernelError('conflict', '任务「' + task.title + '」正在运行');
      if (change && task.status !== 'completed' && (!ext.targetBranch || ext.targetBranch === 'HEAD'))
        throw new KernelError('conflict', '任务「' + task.title + '」未绑定目标分支，无法安全切换');
    }
    const result = await gitExec(
      root,
      change
        ? ['switch', '--no-guess', ...(change.create ? ['-c'] : []), change.branch]
        : ['pull', '--no-rebase', '--ff-only', '--no-autostash', '--no-squash'],
      120000,
    );
    if (result.code !== 0) {
      const reason = redact(result.stderr.trim() || result.stdout.trim());
      if (/already (?:checked out|used by worktree)/i.test(reason)) throw new KernelError('conflict', '分支已被其他工作树占用：' + reason);
      if (!change && /fast-forward|diverg/i.test(reason)) throw new KernelError('conflict', '本地和远端分支已分叉，无法快进拉取');
      throw new KernelError('conflict', reason || 'Git 操作失败');
    }
    return { ok: true as const };
  });
}

export async function recentCommits(dir: string) {
  const out = await gitOrThrow(dir, [
    'log',
    '--no-show-signature',
    '--no-color',
    '-100',
    '-z',
    '--format=%H%x00%an%x00%aI%x00%s',
    'HEAD',
    '--',
  ]);
  const fields = out.split('\0');
  const commits = [];
  for (let i = 0; i + 3 < fields.length; i += 4)
    commits.push({ sha: fields[i]!, author: fields[i + 1]!, date: fields[i + 2]!, subject: fields[i + 3]! });
  return commits;
}

export async function commitPatch(dir: string, sha: string) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha) || !(await recentCommits(dir)).some((c) => c.sha === sha))
    throw new KernelError('bad_request', '提交不在最近的历史中，请刷新');
  const r = await gitExec(
    dir,
    ['show', '--no-show-signature', '--format=', '--first-parent', '--no-color', '--no-ext-diff', '--no-textconv', sha, '--'],
    30000,
    {
      maxBuffer: PATCH_LIMIT * 4,
    },
  );
  if (r.code && r.stdout.length <= PATCH_LIMIT) throw new KernelError('conflict', r.stderr || '读取提交失败');
  return truncatePatch(r.stdout);
}
