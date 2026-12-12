import fs from 'node:fs';
import path from 'node:path';
import { KernelError } from '../errors';

export interface ListFilesInput {
  /** Directory to list: absolute, or relative to `base`. */
  path?: string;
  /** Levels to descend below the listed directory (1 = its direct children only). */
  depth?: number;
  /** The caller's working directory; relative paths resolve against it. */
  base: string | null;
  /** Paths no entry may come from (credential stores, kernel data); `~` expands to `home`. */
  denyRead: readonly string[];
  home: string;
  maxEntries?: number;
}

export interface ListFilesResult {
  root: string;
  /** Root-relative paths; directories end with `/`, symlinks with `@` (never followed). */
  entries: string[];
  truncated: boolean;
}

const DEFAULT_DEPTH = 2;
const DEFAULT_MAX_ENTRIES = 400;
/** Listed but never descended into: large and rarely what a reader is after. */
const OPAQUE_DIRS = new Set(['.git', 'node_modules', '.venv', '__pycache__', '.next', 'dist', 'build']);

const expandHome = (p: string, home: string): string => (p === '~' ? home : p.startsWith('~/') ? path.join(home, p.slice(2)) : p);
const real = (p: string): string => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};
const within = (p: string, root: string): boolean => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/** Read-only directory listing for seats whose own CLI cannot list (commands denied); honours the same read-deny list. */
export function listFiles(i: ListFilesInput): ListFilesResult {
  const requested = i.path?.trim() || '.';
  const expanded = expandHome(requested, i.home);
  if (!path.isAbsolute(expanded) && !i.base) throw new KernelError('bad_request', '当前席位没有工作目录，请给出绝对路径');
  const root = path.resolve(i.base ?? '/', expanded);
  const deny = [
    ...new Set(
      i.denyRead.flatMap((p) => {
        const abs = path.resolve(expandHome(p, i.home));
        return [abs, real(abs)];
      }),
    ),
  ];
  const denied = (p: string): boolean => {
    const r = real(p);
    return deny.some((d) => within(p, d) || within(r, d));
  };
  if (denied(root)) throw new KernelError('bad_request', `该路径受保护，不可列出：${requested}`);
  let st: fs.Stats;
  try {
    st = fs.statSync(root);
  } catch {
    throw new KernelError('not_found', `目录不存在：${root}`);
  }
  if (!st.isDirectory()) throw new KernelError('bad_request', `不是目录：${root}`);

  const depth = Math.max(1, Math.min(i.depth ?? DEFAULT_DEPTH, 4));
  const max = i.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const entries: string[] = [];
  let truncated = false;
  // Breadth-first, so a truncated listing still shows every top-level entry before any deep one.
  let level: string[] = [''];
  for (let d = 1; d <= depth && level.length > 0 && !truncated; d++) {
    const next: string[] = [];
    for (const rel of level) {
      let dirents: fs.Dirent[];
      try {
        dirents = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
      } catch {
        continue;
      }
      dirents.sort((a, b) => a.name.localeCompare(b.name));
      for (const e of dirents) {
        const childRel = rel ? `${rel}/${e.name}` : e.name;
        if (denied(path.join(root, childRel))) continue;
        if (entries.length >= max) {
          truncated = true;
          break;
        }
        if (e.isSymbolicLink()) entries.push(`${childRel}@`);
        else if (e.isDirectory()) {
          entries.push(`${childRel}/`);
          if (!OPAQUE_DIRS.has(e.name)) next.push(childRel);
        } else entries.push(childRel);
      }
      if (truncated) break;
    }
    level = next;
  }
  return { root, entries, truncated };
}
