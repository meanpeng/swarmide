import fs from 'node:fs';
import path from 'node:path';
import type { AbsPath, WorkspaceDirEntry, WorkspaceDirListing, WorkspaceFilePreview } from '@swarmide/shared';
import { KernelError } from '../errors';

/** 单文件预览上限：文本 1 MiB，图片 8 MiB。超出时只返回 too_large 元信息。 */
export const PREVIEW_TEXT_MAX_BYTES = 1024 * 1024;
export const PREVIEW_IMAGE_MAX_BYTES = 8 * 1024 * 1024;

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.bmp': 'image/bmp', '.ico': 'image/x-icon',
};

/**
 * 解析项目目录内的相对路径。拒绝绝对路径、`..` 越界、NUL，并对符号链接做 realpath 复核，
 * 防止仓库内的软链指向项目外的文件（如 ~/.ssh）。
 */
export function resolveInsideProject(projectDir: string, relPath: string, opts: { allowRoot?: boolean } = {}): AbsPath {
  if (typeof relPath !== 'string' || (relPath.length === 0 && !opts.allowRoot) || relPath.includes('\0')) {
    throw new KernelError('bad_request', '非法路径');
  }
  if (path.isAbsolute(relPath)) throw new KernelError('bad_request', `非法路径（需为项目内相对路径）: ${relPath}`);
  const root = path.resolve(projectDir);
  const target = path.resolve(root, relPath);
  if ((target === root && !opts.allowRoot) || (target !== root && !target.startsWith(root + path.sep))) {
    throw new KernelError('bad_request', `非法路径（越出项目目录）: ${relPath}`);
  }
  let realRoot: string;
  let realTarget: string;
  try {
    realRoot = fs.realpathSync(root);
    realTarget = fs.realpathSync(target);
  } catch {
    throw new KernelError('not_found', `文件不存在: ${relPath}`);
  }
  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
    throw new KernelError('bad_request', `非法路径（符号链接指向项目目录之外）: ${relPath}`);
  }
  return realTarget as AbsPath;
}

export function readWorkspaceFilePreview(projectDir: AbsPath, relPath: string): WorkspaceFilePreview {
  const abs = resolveInsideProject(projectDir, relPath);
  const stat = fs.statSync(abs);
  if (!stat.isFile()) throw new KernelError('bad_request', `不是文件: ${relPath}`);
  const ext = path.extname(abs).toLowerCase();
  const base = { path: relPath, sizeBytes: stat.size };
  const imageMime = IMAGE_MIME[ext];
  if (imageMime) {
    if (stat.size > PREVIEW_IMAGE_MAX_BYTES) return { ...base, kind: 'too_large' };
    return { ...base, kind: 'image', dataUrl: `data:${imageMime};base64,${fs.readFileSync(abs).toString('base64')}` };
  }
  if (stat.size > PREVIEW_TEXT_MAX_BYTES) return { ...base, kind: 'too_large' };
  const buf = fs.readFileSync(abs);
  if (buf.includes(0)) return { ...base, kind: 'binary' };
  return { ...base, kind: 'text', content: buf.toString('utf8') };
}

/** 目录树单层列出上限；超出时 truncated=true，由 UI 提示。 */
export const LIST_DIR_MAX_ENTRIES = 5000;
const HIDDEN_NAMES = new Set(['.git', '.DS_Store']);

/**
 * 只读列出项目内一个目录的直接子项（目录优先、按名称排序）。`relDir` 为空或 `.` 表示项目根。
 * 与 readWorkspaceFilePreview 共用路径限制；指向项目外的符号链接条目直接隐藏。
 */
export function listWorkspaceDir(projectDir: AbsPath, relDir: string): WorkspaceDirListing {
  if (path.isAbsolute(relDir)) throw new KernelError('bad_request', `非法路径（需为项目内相对路径）: ${relDir}`);
  const rel = relDir === '.' ? '' : relDir.replace(/\/+$/, '');
  const abs = resolveInsideProject(projectDir, rel, { allowRoot: true });
  if (!fs.statSync(abs).isDirectory()) throw new KernelError('bad_request', `不是目录: ${relDir}`);
  const realRoot = fs.realpathSync(path.resolve(projectDir));
  const entries: WorkspaceDirEntry[] = [];
  let truncated = false;
  for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
    if (HIDDEN_NAMES.has(ent.name)) continue;
    const full = path.join(abs, ent.name);
    let stat: fs.Stats;
    try {
      if (ent.isSymbolicLink()) {
        const real = fs.realpathSync(full);
        if (real !== realRoot && !real.startsWith(realRoot + path.sep)) continue;
        stat = fs.statSync(full);
      } else stat = fs.statSync(full);
    } catch { continue; }
    if (entries.length >= LIST_DIR_MAX_ENTRIES) { truncated = true; break; }
    if (stat.isDirectory()) entries.push({ name: ent.name, kind: 'dir' });
    else if (stat.isFile()) entries.push({ name: ent.name, kind: 'file', sizeBytes: stat.size });
  }
  entries.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'dir' ? -1 : 1));
  return { path: rel, entries, truncated };
}
