import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EXPERIENCE_CATEGORY_LABEL, type AbsPath, type ExperienceEntry, type ExperienceExportResult } from '@swarmide/shared';
import { KernelError } from '../errors';
import { sha256 } from '../util/ids';
import { normalizeProjectDir, seatMirrorFilename, workspaceKeyFor } from './similarity';

export const DEFAULT_EXPORT_SUBDIR = '.swarmide/experience';
const EXPORT_MANIFEST_RE = /<!--\s*swarmide-exported-files:\s*(\{[\s\S]*?\}|\[[\s\S]*?\])\s*-->/;
const sha256Buf = (data: string | Buffer) => crypto.createHash('sha256').update(data).digest('hex');
export const resolveMirrorDir = (dataDir: AbsPath, projectDir: AbsPath): AbsPath =>
  path.join(path.resolve(dataDir), 'workspace-memory', workspaceKeyFor(projectDir));
const isInsideOrEqual = (parent: AbsPath, child: AbsPath) => {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};
const hasGitSegment = (relPath: string) =>
  relPath
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean)
    .some((s) => s.toLowerCase() === '.git');

export function findGitRepoRoot(dir: AbsPath): AbsPath | null {
  for (let cur = normalizeProjectDir(dir); ; cur = path.dirname(cur)) {
    try {
      if (fs.existsSync(path.join(cur, '.git'))) return cur;
    } catch {
      /* ignore */
    }
    if (path.dirname(cur) === cur) return null;
  }
}

export function assertSafeMirrorDir(dataDir: AbsPath, projectDir: AbsPath): AbsPath {
  const normProject = normalizeProjectDir(projectDir),
    gitRoot = findGitRepoRoot(normProject);
  const protectedRoots = gitRoot && gitRoot !== normProject ? [normProject, gitRoot] : [normProject];
  const absDataDir = path.resolve(dataDir),
    realDataDir = fs.existsSync(absDataDir) ? fs.realpathSync.native(absDataDir) : absDataDir;
  const memRoot = path.join(realDataDir, 'workspace-memory'),
    mirrorDir = path.join(memRoot, workspaceKeyFor(normProject));
  const checkOutside = (candidate: AbsPath, label: string) => {
    for (const root of protectedRoots)
      if (isInsideOrEqual(root, candidate)) throw new KernelError('bad_request', `镜像目录禁止落入业务工作区或所属 Git 仓库内：${label}`);
  };
  checkOutside(realDataDir, absDataDir);
  for (const dirPath of [memRoot, mirrorDir]) {
    if (!fs.existsSync(dirPath)) continue;
    const lst = fs.lstatSync(dirPath);
    if (lst.isSymbolicLink()) throw new KernelError('bad_request', `镜像目录不可为符号链接：${dirPath}`);
    if (!lst.isDirectory()) throw new KernelError('bad_request', `镜像路径不是目录：${dirPath}`);
    const realPath = fs.realpathSync.native(dirPath);
    if (!isInsideOrEqual(realDataDir, realPath)) throw new KernelError('bad_request', `镜像目录越出应用数据目录边界：${dirPath}`);
    checkOutside(realPath, dirPath);
  }
  checkOutside(memRoot, memRoot);
  checkOutside(mirrorDir, mirrorDir);
  return mirrorDir;
}

function formatDate(ms: number): string {
  const d = new Date(ms),
    p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function renderEntry(e: ExperienceEntry): string {
  const lines = [
    `### ${e.title}${e.pinned ? ' [置顶]' : ''}`,
    `- 编号：\`${e.id}\` · 分类：${EXPERIENCE_CATEGORY_LABEL[e.category] ?? e.category} · 状态：${e.status === 'active' ? '生效中' : '已过期'} · 主动查阅：${e.hitCount}`,
  ];
  if (e.paths.length > 0) lines.push(`- 关联路径：${e.paths.map((p) => `\`${p}\``).join('、')}`);
  lines.push(
    `- 更新：${[e.sourceSeatHandle ? `@${e.sourceSeatHandle}` : '', e.sourceModelId ?? '', formatDate(e.updatedAt)].filter(Boolean).join(' · ')}`,
    '',
    e.detail,
  );
  return lines.join('\n');
}

function renderScopeMarkdown(heading: string, projectDir: AbsPath, entries: ExperienceEntry[], includeExpired: boolean): string {
  const active = entries.filter((e) => e.status === 'active'),
    expired = includeExpired ? entries.filter((e) => e.status === 'expired') : [];
  const lines = [
    `# ${heading}`,
    '',
    `> 工作区：\`${projectDir}\``,
    '> 由 SwarmIDE 自动镜像生成（单一事实源为本地 SQLite，请通过界面或内置工具维护）。',
    '',
  ];
  if (active.length === 0) lines.push('_暂无生效经验。_', '');
  else {
    lines.push(`## 生效中（${active.length}）`, '');
    for (const e of active) lines.push(renderEntry(e), '');
  }
  if (expired.length > 0) {
    lines.push(`## 已过期（${expired.length}）`, '');
    for (const e of expired) lines.push(renderEntry(e), '');
  }
  return lines.join('\n').trimEnd() + '\n';
}

function atomicWrite(filePath: AbsPath, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (fs.existsSync(filePath) && fs.lstatSync(filePath).isSymbolicLink())
    throw new KernelError('bad_request', `拒绝写入符号链接目标文件：${filePath}`);
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, content, 'utf8');
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
    throw err;
  }
}

function unlinkIfPlainFile(p: AbsPath): void {
  try {
    const lst = fs.lstatSync(p);
    if (!lst.isSymbolicLink() && lst.isFile()) fs.rmSync(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }
}

function groupBySeat(entries: ExperienceEntry[]): Array<[string, string, ExperienceEntry[]]> {
  const bySeat = new Map<string, ExperienceEntry[]>();
  for (const e of entries)
    if (e.scope === 'seat' && e.seatHandle) (bySeat.get(e.seatHandle) ?? bySeat.set(e.seatHandle, []).get(e.seatHandle)!).push(e);
  const used = new Set(['_shared.md', 'readme.md']),
    out: Array<[string, string, ExperienceEntry[]]> = [];
  for (const [handle, list] of [...bySeat.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    let file = seatMirrorFilename(handle);
    if (used.has(file.toLowerCase())) file = `${file.replace(/\.md$/, '')}-${sha256(handle).slice(0, 8)}.md`;
    used.add(file.toLowerCase());
    out.push([handle, file, list]);
  }
  return out;
}

export function syncWorkspaceMirror(dataDir: AbsPath, projectDir: AbsPath, entries: ExperienceEntry[]): AbsPath {
  const normDir = normalizeProjectDir(projectDir),
    mirrorDir = assertSafeMirrorDir(dataDir, normDir);
  fs.mkdirSync(mirrorDir, { recursive: true });
  assertSafeMirrorDir(dataDir, normDir);
  const expected = new Set<string>(),
    shared = entries.filter((e) => e.scope === 'shared');
  if (shared.length > 0) {
    expected.add('_shared.md');
    atomicWrite(path.join(mirrorDir, '_shared.md'), renderScopeMarkdown('工作区公共经验', normDir, shared, true));
  }
  for (const [handle, file, list] of groupBySeat(entries)) {
    expected.add(file);
    atomicWrite(path.join(mirrorDir, file), renderScopeMarkdown(`成员经验 · ${handle}`, normDir, list, true));
  }
  for (const name of fs.readdirSync(mirrorDir))
    if (name.endsWith('.md') && !expected.has(name)) unlinkIfPlainFile(path.join(mirrorDir, name));
  return mirrorDir;
}

export function resolveSafeExportDir(projectDir: AbsPath, targetSubdir?: string): { exportDir: AbsPath; relativeDir: string } {
  const normRoot = normalizeProjectDir(projectDir);
  if (!fs.existsSync(normRoot) || !fs.statSync(normRoot).isDirectory())
    throw new KernelError('bad_request', `工作区目录不存在：${projectDir}`);
  const raw = (targetSubdir ?? DEFAULT_EXPORT_SUBDIR).trim();
  if (!raw || path.isAbsolute(raw) || raw.startsWith('~') || raw.includes('\0'))
    throw new KernelError('bad_request', `导出目录必须为工作区内的相对路径（非法路径：${raw}）`);
  const segs = raw.replace(/\\/g, '/').split('/').filter(Boolean);
  if (segs.length === 0 || segs.some((s) => s === '..' || s === '.'))
    throw new KernelError('bad_request', `导出路径包含非法目录段（不允许 .. 或 .）：${raw}`);
  if (segs.some((s) => s.toLowerCase() === '.git')) throw new KernelError('bad_request', '禁止导出到 .git 元数据目录内');
  const exportDir = path.resolve(normRoot, ...segs),
    rel = path.relative(normRoot, exportDir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new KernelError('bad_request', `导出路径超出工作区边界：${raw}`);
  const rootGitReal = fs.existsSync(path.join(normRoot, '.git')) ? fs.realpathSync.native(path.join(normRoot, '.git')) : null;
  let cur = normRoot;
  for (const seg of segs) {
    cur = path.join(cur, seg);
    if (!fs.existsSync(cur)) break;
    const realCur = fs.realpathSync.native(cur),
      relReal = path.relative(normRoot, realCur);
    if (relReal.startsWith('..') || path.isAbsolute(relReal))
      throw new KernelError('bad_request', `导出路径经过指向工作区外的符号链接：${raw}`);
    if (hasGitSegment(relReal) || (rootGitReal && isInsideOrEqual(rootGitReal, realCur)))
      throw new KernelError('bad_request', `导出路径指向 Git 元数据目录：${raw}`);
    if (fs.lstatSync(cur).isFile()) throw new KernelError('bad_request', `导出目标路径已存在同名文件：${rel}`);
  }
  return { exportDir, relativeDir: rel.replace(/\\/g, '/') };
}

function readPreviousManifest(exportDir: AbsPath): { exists: boolean; owned: boolean; files: Map<string, string | null> } {
  const readmePath = path.join(exportDir, 'README.md');
  if (!fs.existsSync(readmePath)) return { exists: false, owned: true, files: new Map() };
  const lst = fs.lstatSync(readmePath);
  if (lst.isSymbolicLink() || !lst.isFile()) throw new KernelError('conflict', '导出目录中的 README.md 不是普通文件，已中止导出以避免覆盖');
  const m = EXPORT_MANIFEST_RE.exec(fs.readFileSync(readmePath, 'utf8'));
  if (!m?.[1]) return { exists: true, owned: false, files: new Map() };
  const safeName = (f: unknown): f is string =>
    typeof f === 'string' && f.endsWith('.md') && !f.includes('/') && !f.includes('\\') && f !== '..' && f !== '.';
  try {
    const parsed = JSON.parse(m[1]) as unknown;
    const files = new Map<string, string | null>();
    if (Array.isArray(parsed)) {
      for (const f of parsed) if (safeName(f)) files.set(f, null);
    } else if (parsed && typeof parsed === 'object') {
      for (const [f, h] of Object.entries(parsed))
        if (safeName(f)) files.set(f, typeof h === 'string' && /^[0-9a-f]{64}$/i.test(h) ? h.toLowerCase() : null);
    } else return { exists: true, owned: false, files };
    return { exists: true, owned: true, files };
  } catch {
    return { exists: true, owned: false, files: new Map() };
  }
}

export function exportWorkspaceExperience(
  projectDir: AbsPath,
  targetSubdir: string | undefined,
  entries: ExperienceEntry[],
): ExperienceExportResult {
  const normRoot = normalizeProjectDir(projectDir),
    { exportDir, relativeDir } = resolveSafeExportDir(normRoot, targetSubdir);
  const active = entries.filter((e) => e.status === 'active'),
    prev = readPreviousManifest(exportDir);
  if (prev.exists && !prev.owned)
    throw new KernelError('conflict', `导出目录 ${relativeDir} 已存在非 SwarmIDE 生成的 README.md，请先备份或更换导出目录`);
  const planned = new Map<string, string>();
  const indexLines = ['# 工作区项目经验索引', '', `> 导出时间：${formatDate(Date.now())} · 生效条目总数：${active.length}`, ''];
  const shared = active.filter((e) => e.scope === 'shared');
  if (shared.length > 0) {
    planned.set('_shared.md', renderScopeMarkdown('工作区公共经验', normRoot, shared, false));
    indexLines.push(`- [工作区公共经验](./_shared.md)（${shared.length} 条）`);
  }
  for (const [handle, file, list] of groupBySeat(active)) {
    planned.set(file, renderScopeMarkdown(`成员经验 · ${handle}`, normRoot, list, false));
    indexLines.push(`- [成员经验 · ${handle}](./${file})（${list.length} 条）`);
  }
  if (active.length === 0) indexLines.push('_当前工作区暂无生效经验。_');
  for (const file of planned.keys()) {
    const target = path.join(exportDir, file);
    if (!fs.existsSync(target)) continue;
    const lst = fs.lstatSync(target);
    if (lst.isSymbolicLink() || !lst.isFile())
      throw new KernelError('conflict', `导出目标 ${relativeDir}/${file} 不是普通文件，已中止导出`);
    if (!prev.files.has(file))
      throw new KernelError('conflict', `导出目录已存在人工维护的同名文件 ${relativeDir}/${file}，已中止导出避免覆盖`);
    const recordedHash = prev.files.get(file);
    if (recordedHash && sha256Buf(fs.readFileSync(target)) !== recordedHash)
      throw new KernelError('conflict', `文件 ${relativeDir}/${file} 已被人工修改，已中止导出避免覆盖你的编辑`);
  }
  fs.mkdirSync(exportDir, { recursive: true });
  const exportedFiles: string[] = [],
    nextManifest: Record<string, string> = {};
  for (const [file, content] of planned) {
    atomicWrite(path.join(exportDir, file), content);
    nextManifest[file] = sha256(content);
    exportedFiles.push(`${relativeDir}/${file}`);
  }
  for (const [oldName, recordedHash] of prev.files) {
    if (oldName === 'README.md' || planned.has(oldName)) continue;
    const p = path.join(exportDir, oldName);
    if (
      recordedHash &&
      fs.existsSync(p) &&
      !fs.lstatSync(p).isSymbolicLink() &&
      fs.lstatSync(p).isFile() &&
      sha256Buf(fs.readFileSync(p)) !== recordedHash
    )
      continue;
    unlinkIfPlainFile(p);
  }
  exportedFiles.unshift(`${relativeDir}/README.md`);
  indexLines.push('', `<!-- swarmide-exported-files: ${JSON.stringify(nextManifest)} -->`, '');
  atomicWrite(path.join(exportDir, 'README.md'), indexLines.join('\n'));
  return { projectDir: normRoot, exportDir, relativeDir, files: exportedFiles, exportedEntries: active.length };
}
