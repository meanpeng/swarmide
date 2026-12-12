import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AbsPath } from '@swarmide/shared';
import { PREVIEW_TEXT_MAX_BYTES, readWorkspaceFilePreview, resolveInsideProject } from '../src/worktree/filePreview';

function fixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-'));
  const proj = path.join(base, 'proj');
  fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'src', 'a.ts'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(proj, 'README.md'), '# hi');
  fs.writeFileSync(path.join(proj, 'pic.png'), Buffer.from([137, 80, 78, 71]));
  fs.writeFileSync(path.join(proj, 'bin.dat'), Buffer.from([1, 0, 2]));
  fs.writeFileSync(path.join(base, 'secret.txt'), 'TOP SECRET');
  return { base, proj: proj as AbsPath };
}

test('reads text, image and binary files inside the project', () => {
  const { proj } = fixture();
  const t = readWorkspaceFilePreview(proj, 'src/a.ts');
  assert.equal(t.kind, 'text');
  assert.equal(t.content, 'export const a = 1;\n');
  const img = readWorkspaceFilePreview(proj, 'pic.png');
  assert.equal(img.kind, 'image');
  assert.ok(img.dataUrl?.startsWith('data:image/png;base64,'));
  assert.equal(readWorkspaceFilePreview(proj, 'bin.dat').kind, 'binary');
});

test('rejects traversal, absolute paths, NUL and the root itself', () => {
  const { base, proj } = fixture();
  for (const bad of ['../secret.txt', 'src/../../secret.txt', path.join(base, 'secret.txt'), 'a\0b', '', '.', 'src/..']) {
    assert.throws(() => resolveInsideProject(proj, bad), /非法路径|不存在/, `should reject ${JSON.stringify(bad)}`);
  }
});

test('rejects symlinks escaping the project directory', () => {
  const { base, proj } = fixture();
  fs.symlinkSync(path.join(base, 'secret.txt'), path.join(proj, 'link.txt'));
  assert.throws(() => readWorkspaceFilePreview(proj, 'link.txt'), /符号链接/);
  fs.symlinkSync(path.join(proj, 'README.md'), path.join(proj, 'ok-link.md'));
  assert.equal(readWorkspaceFilePreview(proj, 'ok-link.md').kind, 'text');
});

test('reports not found, directories and oversize files without reading content', () => {
  const { proj } = fixture();
  assert.throws(() => readWorkspaceFilePreview(proj, 'nope.txt'), /不存在/);
  assert.throws(() => readWorkspaceFilePreview(proj, 'src'), /不是文件/);
  fs.writeFileSync(path.join(proj, 'big.txt'), Buffer.alloc(PREVIEW_TEXT_MAX_BYTES + 1, 97));
  const big = readWorkspaceFilePreview(proj, 'big.txt');
  assert.equal(big.kind, 'too_large');
  assert.equal(big.content, undefined);
});

import { listWorkspaceDir, LIST_DIR_MAX_ENTRIES } from '../src/worktree/filePreview';

test('listDir: lists one level, dirs first, hides .git/.DS_Store, root via empty path', () => {
  const { proj } = fixture();
  fs.mkdirSync(path.join(proj, '.git'));
  fs.writeFileSync(path.join(proj, '.DS_Store'), 'x');
  const root = listWorkspaceDir(proj, '');
  assert.deepEqual(
    root.entries.map((e) => `${e.kind}:${e.name}`),
    ['dir:src', 'file:bin.dat', 'file:pic.png', 'file:README.md'],
  );
  assert.equal(root.truncated, false);
  assert.deepEqual(
    listWorkspaceDir(proj, 'src/').entries.map((e) => e.name),
    ['a.ts'],
  );
  assert.equal(listWorkspaceDir(proj, '.').path, '');
});

test('listDir: rejects traversal, absolute, files; hides escaping symlinks but keeps inner ones', () => {
  const { base, proj } = fixture();
  for (const bad of ['..', '../', 'src/../..', path.join(base), '/', '//'])
    assert.throws(() => listWorkspaceDir(proj, bad), /非法路径/, bad);
  assert.throws(() => listWorkspaceDir(proj, 'README.md'), /不是目录/);
  assert.throws(() => listWorkspaceDir(proj, 'nope'), /不存在/);
  fs.symlinkSync(base, path.join(proj, 'out-dir'));
  fs.symlinkSync(path.join(base, 'secret.txt'), path.join(proj, 'out.txt'));
  fs.symlinkSync(path.join(proj, 'src'), path.join(proj, 'in-dir'));
  const names = listWorkspaceDir(proj, '').entries.map((e) => e.name);
  assert.ok(!names.includes('out-dir') && !names.includes('out.txt'));
  assert.ok(names.includes('in-dir'));
  assert.throws(() => listWorkspaceDir(proj, 'out-dir'), /符号链接/);
});

test('listDir: caps very large directories', () => {
  const { proj } = fixture();
  fs.mkdirSync(path.join(proj, 'big'));
  for (let i = 0; i < LIST_DIR_MAX_ENTRIES + 3; i++) fs.writeFileSync(path.join(proj, 'big', `f${i}`), '');
  const r = listWorkspaceDir(proj, 'big');
  assert.equal(r.entries.length, LIST_DIR_MAX_ENTRIES);
  assert.equal(r.truncated, true);
});
