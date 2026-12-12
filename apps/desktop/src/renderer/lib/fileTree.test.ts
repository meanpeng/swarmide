import { describe, expect, it } from 'vitest';
import type { WorkspaceDirEntry } from '@swarmide/shared';
import {
  FILE_TREE_STORAGE_KEY,
  MAX_PATHS_PER_PROJECT,
  MAX_REMEMBERED_PROJECTS,
  MAX_TREE_WIDTH,
  MIN_TREE_WIDTH,
  ancestorDirs,
  clampTreeWidth,
  emptyMemory,
  flattenTree,
  getRememberedExpanded,
  loadFileTreeMemory,
  pruneExpanded,
  rememberExpanded,
  saveFileTreeMemory,
  toProjectRelative,
} from './fileTree';

const mem = () => {
  const m = new Map<string, string>();
  return { m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};

describe('toProjectRelative', () => {
  it.each<[string | null, string, string | null]>([
    ['/p/app', '/p/app/src/a.ts', 'src/a.ts'],
    ['/p/app/', '/p/app//src/./a.ts', 'src/a.ts'],
    ['/p/app', '/p/app/src/../b.ts', 'b.ts'],
    ['/p/app', '/p/app', null],
    ['/p/app', '/p/app2/a.ts', null],
    ['/p/app', '/p/app/../other/a.ts', null],
    ['/p/app', 'src/a.ts', null],
    [null, '/p/app/a.ts', null],
    ['/p/app', '/p/app/a\0b', null],
  ])('toProjectRelative(%j, %j) -> %j', (root, abs, expected) => {
    expect(toProjectRelative(root, abs)).toBe(expected);
  });
});

describe('flattenTree / ancestorDirs', () => {
  const E = (name: string, kind: 'dir' | 'file'): WorkspaceDirEntry => ({ name, kind });
  const children = new Map<string, WorkspaceDirEntry[]>([
    ['', [E('src', 'dir'), E('docs', 'dir'), E('a.md', 'file')]],
    ['src', [E('lib', 'dir'), E('x.ts', 'file')]],
    ['src/lib', [E('y.ts', 'file')]],
  ]);

  it('only descends into expanded loaded dirs, tracks depth, and computes ancestors', () => {
    expect(flattenTree(children, new Set()).map((r) => r.path)).toEqual(['src', 'docs', 'a.md']);
    const rows = flattenTree(children, new Set(['src', 'src/lib']));
    expect(rows.map((r) => `${r.depth}:${r.path}`)).toEqual(['0:src', '1:src/lib', '2:src/lib/y.ts', '1:src/x.ts', '0:docs', '0:a.md']);
    expect(rows.find((r) => r.path === 'docs')!.loaded).toBe(false);
    expect(flattenTree(children, new Set(['docs'])).map((r) => r.path)).toEqual(['src', 'docs', 'a.md']);
    expect(ancestorDirs('a/b/c.ts')).toEqual(['a', 'a/b']);
    expect(ancestorDirs('c.ts')).toEqual([]);
  });
});

describe('expansion memory', () => {
  it('prefers shallow paths when over cap and keeps most recent projects LRU-ordered', () => {
    const kept = pruneExpanded([...Array.from({ length: 150 }, (_, i) => `deep/a/b/c${i}`), 'z', 'a', 'src/lib']);
    expect(kept).toHaveLength(MAX_PATHS_PER_PROJECT);
    expect(kept.slice(0, 3)).toEqual(['a', 'z', 'src/lib']);
    expect(kept.includes('deep/a/b/c99')).toBe(false);
    expect(kept.includes('src/lib')).toBe(true);

    let m = emptyMemory();
    for (let i = 0; i < MAX_REMEMBERED_PROJECTS + 5; i++) m = rememberExpanded(m, `/p/${i}`, ['src']);
    expect(m.projects).toHaveLength(MAX_REMEMBERED_PROJECTS);
    expect(m.projects[0]!.dir).toBe(`/p/${MAX_REMEMBERED_PROJECTS + 4}`);
    expect(getRememberedExpanded(m, '/p/0')).toEqual([]);
    m = rememberExpanded(m, '/p/10', ['x', 'x/y']);
    expect(m.projects[0]).toEqual({ dir: '/p/10', expanded: ['x', 'x/y'] });
  });

  it('round-trips through storage, clamps width and ignores junk', () => {
    const s = mem();
    saveFileTreeMemory({ width: 9999, projects: [{ dir: '/p', expanded: ['src'] }] }, s);
    expect(loadFileTreeMemory(s)).toEqual({ width: MAX_TREE_WIDTH, projects: [{ dir: '/p', expanded: ['src'] }] });
    expect(clampTreeWidth(10)).toBe(MIN_TREE_WIDTH);
    s.m.set(
      FILE_TREE_STORAGE_KEY,
      JSON.stringify({ width: 'x', projects: [{ dir: '/p', expanded: ['/abs', '../up', 'ok', 5] }, { nope: 1 }] }),
    );
    expect(loadFileTreeMemory(s).projects).toEqual([{ dir: '/p', expanded: ['ok'] }]);
    s.m.set(FILE_TREE_STORAGE_KEY, '{bad');
    expect(loadFileTreeMemory(s)).toEqual(emptyMemory());
  });
});
