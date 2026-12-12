import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ shell: { showItemInFolder: vi.fn() } }));

const { validateFolderPath } = await import('./openFileAt');

describe('validateFolderPath', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'swm-finder-')));
  const project = path.join(root, 'project');
  fs.mkdirSync(path.join(project, 'src'), { recursive: true });
  fs.writeFileSync(path.join(project, 'run.command'), '#!/bin/sh\n');
  fs.mkdirSync(path.join(root, 'Evil.app', 'Contents'), { recursive: true });
  fs.mkdirSync(path.join(root, 'Disguised', 'Contents'), { recursive: true });
  fs.writeFileSync(path.join(root, 'Disguised', 'Contents', 'Info.plist'), '<plist/>');
  fs.symlinkSync(path.join(root, 'Evil.app'), path.join(root, 'link-to-app'));
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it('accepts an existing absolute directory and returns its normalized real path', () => {
    expect(validateFolderPath(project)).toEqual({ ok: true, path: project });
    expect(validateFolderPath(`${project}/src/../`)).toEqual({ ok: true, path: project });
  });

  it.each([
    ['non-string', 42],
    ['empty', ''],
    ['NUL byte', `${project}\0/x`],
    ['relative', 'project/src'],
    ['missing', path.join(root, 'nope')],
  ])('rejects %s input', (_label, input) => {
    expect(validateFolderPath(input).ok).toBe(false);
  });

  it('rejects files, which openPath would launch', () => {
    expect(validateFolderPath(path.join(project, 'run.command'))).toEqual({ ok: false, error: '目标不是文件夹' });
  });

  it('rejects application bundles, by extension, by Info.plist and through a symlink', () => {
    for (const p of ['Evil.app', 'Disguised', 'link-to-app']) {
      expect(validateFolderPath(path.join(root, p))).toEqual({ ok: false, error: '不支持打开应用程序包' });
    }
  });
});
