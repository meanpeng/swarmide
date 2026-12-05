import type { WorkspaceDirEntry } from '@swarmide/shared';

/** 绝对路径 → 项目内相对路径（POSIX 分隔）。不在项目目录内（含 `..` 越出）返回 null。 */
export function toProjectRelative(projectDir: string | null | undefined, absPath: string): string | null {
  if (!projectDir || !absPath || absPath.includes('\0')) return null;
  const root = normalizeAbs(projectDir);
  const target = normalizeAbs(absPath);
  if (!root || !target || !target.startsWith(`${root}/`)) return null;
  return target.slice(root.length + 1);
}

/** 折叠 `.`、`..` 与重复分隔符；非绝对路径返回 null；`..` 越过根返回 null。 */
function normalizeAbs(p: string): string | null {
  const unified = p.replace(/\\/g, '/');
  if (!unified.startsWith('/')) return null;
  const out: string[] = [];
  for (const seg of unified.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') { if (out.length === 0) return null; out.pop(); } else out.push(seg);
  }
  return `/${out.join('/')}`;
}

export const joinRel = (dir: string, name: string): string => (dir ? `${dir}/${name}` : name);
export const parentOf = (rel: string): string => rel.slice(0, Math.max(0, rel.lastIndexOf('/')));

/** `a/b/c.ts` → ['a', 'a/b']（不含自身与根）。 */
export function ancestorDirs(rel: string): string[] {
  const parts = rel.split('/').slice(0, -1);
  return parts.map((_, i) => parts.slice(0, i + 1).join('/'));
}

export interface TreeRow { path: string; name: string; kind: 'dir' | 'file'; depth: number; expanded: boolean; loaded: boolean }

/** 把「已加载的各层目录」按展开状态拍平成可渲染行；未展开目录的子项不出现。 */
export function flattenTree(children: ReadonlyMap<string, WorkspaceDirEntry[]>, expanded: ReadonlySet<string>): TreeRow[] {
  const rows: TreeRow[] = [];
  const walk = (dir: string, depth: number) => {
    for (const e of children.get(dir) ?? []) {
      const p = joinRel(dir, e.name);
      const isOpen = e.kind === 'dir' && expanded.has(p);
      rows.push({ path: p, name: e.name, kind: e.kind, depth, expanded: isOpen, loaded: children.has(p) });
      if (isOpen) walk(p, depth + 1);
    }
  };
  walk('', 0);
  return rows;
}

// ---- 展开状态 / 宽度记忆 ----
export const FILE_TREE_STORAGE_KEY = 'tutti.fileTree.v1';
export const MAX_REMEMBERED_PROJECTS = 20;
export const MAX_PATHS_PER_PROJECT = 100;
export const MIN_TREE_WIDTH = 160;
export const MAX_TREE_WIDTH = 640;
export const DEFAULT_TREE_WIDTH = 280;

export interface FileTreeMemory { width: number; projects: { dir: string; expanded: string[] }[] }
type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

export const clampTreeWidth = (w: number): number => (Number.isFinite(w) ? Math.min(MAX_TREE_WIDTH, Math.max(MIN_TREE_WIDTH, Math.round(w))) : DEFAULT_TREE_WIDTH);

const depthOf = (p: string) => p.split('/').length;

/** 超过上限时优先保留靠近根的路径（深度小者优先，同深度按字典序），保证结果确定。 */
export function pruneExpanded(paths: Iterable<string>, max = MAX_PATHS_PER_PROJECT): string[] {
  return [...new Set(paths)].sort((a, b) => depthOf(a) - depthOf(b) || a.localeCompare(b)).slice(0, max);
}

export function emptyMemory(): FileTreeMemory { return { width: DEFAULT_TREE_WIDTH, projects: [] }; }

export function loadFileTreeMemory(storage: StorageLike | undefined = safeStorage()): FileTreeMemory {
  if (!storage) return emptyMemory();
  try {
    const raw: unknown = JSON.parse(storage.getItem(FILE_TREE_STORAGE_KEY) ?? 'null');
    if (!raw || typeof raw !== 'object') return emptyMemory();
    const r = raw as { width?: unknown; projects?: unknown };
    const projects = Array.isArray(r.projects) ? r.projects.flatMap((p): FileTreeMemory['projects'] => {
      const q = p as { dir?: unknown; expanded?: unknown };
      if (typeof q?.dir !== 'string' || !Array.isArray(q.expanded)) return [];
      return [{ dir: q.dir, expanded: pruneExpanded(q.expanded.filter((x): x is string => typeof x === 'string' && x.length > 0 && !x.startsWith('/') && !x.includes('..'))) }];
    }).slice(0, MAX_REMEMBERED_PROJECTS) : [];
    return { width: typeof r.width === 'number' ? clampTreeWidth(r.width) : DEFAULT_TREE_WIDTH, projects };
  } catch { return emptyMemory(); }
}

export function saveFileTreeMemory(mem: FileTreeMemory, storage: StorageLike | undefined = safeStorage()): void {
  try { storage?.setItem(FILE_TREE_STORAGE_KEY, JSON.stringify(mem)); } catch { /* 存储不可用时仅本次会话生效 */ }
}

export const getRememberedExpanded = (mem: FileTreeMemory, dir: string): string[] => mem.projects.find((p) => p.dir === dir)?.expanded ?? [];

/** 记录某项目的展开集合并置顶（最近使用优先），只保留最近 MAX_REMEMBERED_PROJECTS 个项目。 */
export function rememberExpanded(mem: FileTreeMemory, dir: string, expanded: Iterable<string>): FileTreeMemory {
  const entry = { dir, expanded: pruneExpanded(expanded) };
  return { ...mem, projects: [entry, ...mem.projects.filter((p) => p.dir !== dir)].slice(0, MAX_REMEMBERED_PROJECTS) };
}

function safeStorage(): StorageLike | undefined {
  try { return typeof localStorage === 'undefined' ? undefined : localStorage; } catch { return undefined; }
}
