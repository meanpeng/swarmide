import type { WorkspaceDirEntry } from '@swarmide/shared';
import { safeLocalStorage } from './utils';

function normalizeAbs(p: string): string | null {
  const unified = p.replace(/\\/g, '/');
  if (!unified.startsWith('/')) return null;
  const out: string[] = [];
  for (const seg of unified.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (!out.length) return null;
      out.pop();
    } else out.push(seg);
  }
  return `/${out.join('/')}`;
}

export function toProjectRelative(projectDir: string | null | undefined, absPath: string): string | null {
  if (!projectDir || !absPath || absPath.includes('\0')) return null;
  const root = normalizeAbs(projectDir);
  const target = normalizeAbs(absPath);
  return root && target && target.startsWith(`${root}/`) ? target.slice(root.length + 1) : null;
}

export const joinRel = (dir: string, name: string): string => (dir ? `${dir}/${name}` : name);

export function ancestorDirs(rel: string): string[] {
  const parts = rel.split('/').slice(0, -1);
  return parts.map((_, i) => parts.slice(0, i + 1).join('/'));
}

export interface TreeRow {
  path: string;
  name: string;
  kind: 'dir' | 'file';
  depth: number;
  expanded: boolean;
  loaded: boolean;
}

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

export const FILE_TREE_STORAGE_KEY = 'tutti.fileTree.v1';
export const MAX_REMEMBERED_PROJECTS = 20;
export const MAX_PATHS_PER_PROJECT = 100;
export const MIN_TREE_WIDTH = 160;
export const MAX_TREE_WIDTH = 640;
const DEFAULT_TREE_WIDTH = 280;

export interface FileTreeMemory {
  width: number;
  projects: { dir: string; expanded: string[] }[];
}
type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

export const clampTreeWidth = (w: number): number =>
  Number.isFinite(w) ? Math.min(MAX_TREE_WIDTH, Math.max(MIN_TREE_WIDTH, Math.round(w))) : DEFAULT_TREE_WIDTH;

export const pruneExpanded = (paths: Iterable<string>, max = MAX_PATHS_PER_PROJECT): string[] =>
  [...new Set(paths)].sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b)).slice(0, max);

export const emptyMemory = (): FileTreeMemory => ({ width: DEFAULT_TREE_WIDTH, projects: [] });

export function loadFileTreeMemory(storage: StorageLike | undefined = safeLocalStorage()): FileTreeMemory {
  if (!storage) return emptyMemory();
  try {
    const raw: unknown = JSON.parse(storage.getItem(FILE_TREE_STORAGE_KEY) ?? 'null');
    if (!raw || typeof raw !== 'object') return emptyMemory();
    const r = raw as { width?: unknown; projects?: unknown };
    const projects = Array.isArray(r.projects)
      ? r.projects
          .flatMap((p): FileTreeMemory['projects'] => {
            const q = p as { dir?: unknown; expanded?: unknown };
            if (typeof q?.dir !== 'string' || !Array.isArray(q.expanded)) return [];
            return [
              {
                dir: q.dir,
                expanded: pruneExpanded(
                  q.expanded.filter((x): x is string => typeof x === 'string' && x.length > 0 && !x.startsWith('/') && !x.includes('..')),
                ),
              },
            ];
          })
          .slice(0, MAX_REMEMBERED_PROJECTS)
      : [];
    return { width: typeof r.width === 'number' ? clampTreeWidth(r.width) : DEFAULT_TREE_WIDTH, projects };
  } catch {
    return emptyMemory();
  }
}

export function saveFileTreeMemory(mem: FileTreeMemory, storage: StorageLike | undefined = safeLocalStorage()): void {
  try {
    storage?.setItem(FILE_TREE_STORAGE_KEY, JSON.stringify(mem));
  } catch {
    /* ignore */
  }
}

export const getRememberedExpanded = (mem: FileTreeMemory, dir: string): string[] =>
  mem.projects.find((p) => p.dir === dir)?.expanded ?? [];

export function rememberExpanded(mem: FileTreeMemory, dir: string, expanded: Iterable<string>): FileTreeMemory {
  return {
    ...mem,
    projects: [{ dir, expanded: pruneExpanded(expanded) }, ...mem.projects.filter((p) => p.dir !== dir)].slice(0, MAX_REMEMBERED_PROJECTS),
  };
}
