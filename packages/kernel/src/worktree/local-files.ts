/**
 * Copying the user's Git-ignored local files (`.env.local`, `config/local.yaml`) from the project into a member
 * worktree. Only paths Git ignores in the destination are accepted: the kernel commits member work with `git add -A`,
 * so anything else would end up in a commit. `delivery-paths.ts` keeps them out even if `.gitignore` changes later.
 */
import fs, { constants } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { AbsPath } from '@swarmide/shared';
import { KernelError } from '../errors';
import { gitExec } from './git';

const MAX_ENTRIES = 50_000;
const MASK_FILE_BYTES = 64 * 1024;
const MASK_FILES = 200;

const refuse = (rel: string, why: string) => new KernelError('bad_request', `${rel}：${why}`);
const within = (root: string, target: string) => target === root || target.startsWith(root + path.sep);
const lstat = (p: string) =>
  fsp.lstat(p).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    throw err;
  });

/** Canonical project-relative form; refuses absolute paths, `..`, `.git` and control characters. */
export function normalizeLocalPath(raw: string): string {
  const value = raw.trim();
  if (!value) throw new KernelError('bad_request', '路径不能为空');
  if (/[\x00-\x1f\x7f\\]/.test(value)) throw refuse(JSON.stringify(value), '路径含控制字符或反斜杠');
  if (path.isAbsolute(value) || value.startsWith('~')) throw refuse(value, '只能填写项目内的相对路径');
  const parts = value.split('/').filter((part) => part && part !== '.');
  if (parts.includes('..')) throw refuse(value, '路径越出了项目目录');
  if (parts.some((part) => part.toLowerCase() === '.git')) throw refuse(value, '不能带入 Git 内部文件');
  if (parts.length === 0) throw refuse(value, '不能带入整个项目目录');
  return parts.join('/');
}

type Entry = { rel: string; kind: 'dir' | 'file' } | { rel: string; kind: 'link'; target: string };

/** Lists what one configured path contains. Symlinks must be relative and resolve inside the project. */
async function collect(root: string, rel: string, signal?: AbortSignal): Promise<Entry[]> {
  const parent = path.dirname(path.join(root, rel));
  const realParent = await fsp.realpath(parent).catch(() => null);
  if (!realParent) throw refuse(rel, '主目录里没有这个文件');
  if (realParent !== parent) throw refuse(rel, '上级目录是符号链接，不能带入');
  const out: Entry[] = [];
  const visit = async (cur: string): Promise<void> => {
    signal?.throwIfAborted();
    if (out.length >= MAX_ENTRIES) throw refuse(rel, `文件超过 ${MAX_ENTRIES} 个，请缩小范围或改用初始化命令生成`);
    const abs = path.join(root, cur);
    const stat = await lstat(abs);
    if (!stat) throw refuse(cur, '主目录里没有这个文件');
    if (stat.isSymbolicLink()) {
      const target = await fsp.readlink(abs);
      const real = await fsp.realpath(abs).catch(() => null);
      if (path.isAbsolute(target) || !real || !within(root, real)) throw refuse(cur, '符号链接指向项目目录之外或已失效，不能带入');
      out.push({ rel: cur, kind: 'link', target });
    } else if (stat.isDirectory()) {
      const names = await fsp.readdir(abs);
      if (names.some((name) => name.toLowerCase() === '.git')) throw refuse(cur, '是一个独立的 Git 仓库，不能带入');
      if (names.includes('pyvenv.cfg')) throw refuse(cur, '虚拟环境绑定了绝对路径，复制后不可用，请在初始化命令里重建');
      out.push({ rel: cur, kind: 'dir' });
      for (const name of names) await visit(`${cur}/${name}`);
    } else if (stat.isFile()) out.push({ rel: cur, kind: 'file' });
    // Sockets and pipes carry no content.
  };
  await visit(rel);
  return out;
}

/** `git check-ignore` reports a path only when it is both ignored and untracked in `dir`. */
async function assertIgnored(dir: string, rel: string, entries: readonly Entry[], where: string): Promise<void> {
  const files = entries.filter((e) => e.kind !== 'dir').map((e) => e.rel);
  if (files.length === 0) return;
  const res = await gitExec(dir, ['check-ignore', '-z', '--stdin'], undefined, { input: files.join('\0') + '\0' });
  if (res.code !== 0 && res.code !== 1)
    throw refuse(rel, `无法确认是否被 Git 忽略（${(res.stderr || 'git 执行失败').trim().slice(0, 200)}）`);
  const ignored = new Set(res.stdout.split('\0').filter(Boolean));
  const exposed = files.find((file) => !ignored.has(file));
  if (exposed) {
    const detail = exposed === rel ? '' : `其中的 ${exposed} `;
    throw refuse(rel, `${detail}在${where}里已被 Git 跟踪或没有被忽略，带入后会被提交。请先加入 .gitignore`);
  }
}

/** Explains, per configured path, why it cannot be copied right now. */
export async function inspectLocalFiles(repoRoot: AbsPath, files: readonly string[]): Promise<{ path: string; reason: string }[]> {
  const root = await fsp.realpath(repoRoot);
  const issues: { path: string; reason: string }[] = [];
  for (const file of files) {
    try {
      const rel = normalizeLocalPath(file);
      await assertIgnored(root, rel, await collect(root, rel), '主目录');
    } catch (err) {
      if (!(err instanceof KernelError)) throw err;
      issues.push({ path: file, reason: err.message });
    }
  }
  return issues;
}

/** Real directories only: a tracked symlink in the member's branch must not redirect the copy out of the worktree. */
async function ensureDir(root: string, rel: string): Promise<void> {
  let current = root;
  for (const part of rel.split('/').filter((p) => p && p !== '.')) {
    current = path.join(current, part);
    const stat = await lstat(current);
    if (!stat) await fsp.mkdir(current);
    else if (!stat.isDirectory()) throw refuse(rel, '工作树里的同名路径不是普通目录，未带入');
  }
}

/** Copies the configured paths; whatever already exists in the worktree is kept. */
export async function copyLocalFiles(repoRoot: AbsPath, wtPath: AbsPath, files: readonly string[], signal: AbortSignal): Promise<void> {
  const [root, dest] = await Promise.all([fsp.realpath(repoRoot), fsp.realpath(wtPath)]);
  const plan: Entry[] = [];
  // Everything is checked before the first byte is written.
  for (const file of files) {
    const rel = normalizeLocalPath(file);
    const entries = await collect(root, rel, signal);
    await assertIgnored(dest, rel, entries, '成员工作树');
    plan.push(...entries);
  }
  for (const entry of plan) {
    signal.throwIfAborted();
    if (entry.kind === 'dir') {
      await ensureDir(dest, entry.rel);
      continue;
    }
    await ensureDir(dest, path.dirname(entry.rel));
    const from = path.join(root, entry.rel);
    const to = path.join(dest, entry.rel);
    try {
      if (entry.kind === 'link') await fsp.symlink(entry.target, to);
      else await fsp.copyFile(from, to, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
}

/** Values assigned in small copied text files, so command output that echoes them can be masked. */
export async function localFileValues(wtPath: AbsPath, files: readonly string[]): Promise<string[]> {
  const values = new Set<string>();
  let read = 0;
  const visit = async (rel: string): Promise<void> => {
    if (read >= MASK_FILES) return;
    const abs = path.join(wtPath, rel);
    const stat = await lstat(abs);
    if (stat?.isDirectory()) {
      for (const name of await fsp.readdir(abs)) await visit(`${rel}/${name}`);
    } else if (stat?.isFile() && stat.size <= MASK_FILE_BYTES) {
      read++;
      const text = await fsp.readFile(abs, 'utf8');
      if (text.includes('\0')) return;
      for (const line of text.split(/\r?\n/)) {
        const raw = /^\s*(?:export\s+)?["']?[\w.-]+["']?\s*[=:]\s*(.+?)\s*,?\s*$/.exec(line)?.[1];
        const value = raw?.replace(/^(["'])(.*)\1$/, '$2');
        if (value && value.length >= 8 && !/^(?:https?:\/\/)?(?:localhost|127\.0\.0\.1)\b[^@]*$/.test(value)) values.add(value);
      }
    }
  };
  for (const file of files) await visit(file).catch(() => undefined);
  return [...values].sort((a, b) => b.length - a.length);
}

const CANDIDATE = /(?:^|\/)(?:\.env(?:\.[^/]+)?|[^/]+\.local(?:\.[^/]+)?)$/;

/** Names of ignored files that look like local configuration, offered in the settings page. */
export async function localFileCandidates(repoRoot: AbsPath): Promise<string[]> {
  const res = await gitExec(repoRoot, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z']);
  if (res.code !== 0) return [];
  return res.stdout
    .split('\0')
    .filter((rel) => CANDIDATE.test(rel) && fs.existsSync(path.join(repoRoot, rel)))
    .slice(0, 12);
}
