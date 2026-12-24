/**
 * Package manager download caches an initialization command may write.
 *
 * Only the caches themselves are writable, never `~/.cache` or `~/.cargo` as a whole: those hold executables and files
 * shells load. On a new machine the parents are missing and the sandboxed command cannot create them. Allowing just
 * "create `~/.cache`" would not be safe, because a script could rename a directory it prepared to that name. So the
 * kernel creates what is missing before the run and removes whatever is still empty after it. An existing cache can
 * then be denied removal and replacement, which keeps a script from swapping it for a symlink a later run would follow.
 */
import fs from 'node:fs';
import path from 'node:path';

/** Download caches only: no directory holding executables, shell start-up files or credentials. */
export const CACHE_DIRS: readonly string[] = [
  '.npm',
  '.pnpm-store',
  '.local/share/pnpm/store',
  'Library/pnpm/store',
  '.yarn/berry',
  '.bun/install/cache',
  '.cache/uv',
  '.cache/pip',
  '.cache/pypoetry',
  '.cache/node',
  '.cache/yarn',
  '.cache/puppeteer',
  '.cache/prisma',
  '.cargo/registry',
  '.cargo/git',
  'go/pkg',
  '.m2/repository',
  '.gradle/caches',
  '.gradle/wrapper',
  '.gradle/native',
  '.bundle/cache',
  '.nuget/packages',
  '.composer/cache',
  ...[
    'uv',
    'pip',
    'pypoetry',
    'pnpm',
    'Yarn',
    'node-gyp',
    'go-build',
    'composer',
    'CocoaPods',
    'deno',
    'electron',
    'electron-builder',
    'ms-playwright',
    'Cypress',
  ].map((name) => `Library/Caches/${name}`),
];

/** Directories this process created, with the number of runs still using each. */
const created = new Map<string, number>();

/** True when `dir` is a directory afterwards; a file, dangling link or refused creation makes the cache unavailable. */
function ensure(dir: string, held: Set<string>): boolean {
  try {
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })) {
      fs.mkdirSync(dir);
      created.set(dir, 0);
    }
    if (!fs.statSync(dir).isDirectory()) return false;
  } catch {
    return false;
  }
  if (created.has(dir)) held.add(dir);
  return true;
}

const inside = (dir: string, target: string) => target === dir || target.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);

/**
 * Whether a cache path may lead through `real`, where symlinks took it. Links are the user's own (parents are never
 * writable, caches cannot be replaced), but one made for another purpose must not widen what a script can write:
 * never the home or anything above it, never a protected path, and inside the home only another cache or a plain
 * folder, not some other tool's dot directory or `~/Library`. The cache itself (`last`) may not contain any of these.
 */
function linkAllowed(real: string, home: string, protectedPaths: readonly string[], last: boolean): boolean {
  if (inside(real, home) || protectedPaths.some((p) => inside(p, real) || (last && inside(real, p)))) return false;
  if (!inside(home, real)) return true;
  const caches = CACHE_DIRS.map((dir) => path.join(home, dir));
  if (caches.some((cache) => inside(cache, real))) return true;
  if (caches.some((cache) => inside(real, cache))) return !last;
  const parts = path.relative(home, real).split(path.sep);
  return parts[0] !== 'Library' && !parts.some((part) => part.startsWith('.'));
}

/** Makes the caches exist and returns their real paths. `release` removes the directories that stayed empty. */
export function holdCacheDirs(home: string, protectedPaths: readonly string[] = []): { dirs: string[]; release: () => void } {
  const held = new Set<string>();
  const root = fs.realpathSync.native(home);
  const dirs = new Set<string>();
  for (const rel of CACHE_DIRS) {
    const parts = rel.split('/');
    let current = root;
    // Checked after every step, so nothing is created behind a link that is not followed.
    const usable = parts.every((part, i) => {
      const next = path.join(current, part);
      if (!ensure(next, held)) return false;
      current = fs.realpathSync.native(next);
      const linked = current !== path.join(root, ...parts.slice(0, i + 1));
      return !linked || linkAllowed(current, root, protectedPaths, i === parts.length - 1);
    });
    if (usable) dirs.add(current);
  }
  for (const dir of held) created.set(dir, created.get(dir)! + 1);
  return {
    dirs: [...dirs],
    release: () => {
      for (const dir of [...held].sort((a, b) => b.length - a.length)) {
        const users = created.get(dir)! - 1;
        created.set(dir, users);
        if (users > 0) continue;
        created.delete(dir);
        try {
          fs.rmdirSync(dir);
        } catch {
          /* in use now: it stays */
        }
      }
    },
  };
}
