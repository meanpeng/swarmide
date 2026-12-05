import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { shell } from 'electron';

export interface EditorCli {
  name: string;
  candidates: string[];
  buildArgs(filePath: string, line?: number): string[];
}

const gotoArgs = (filePath: string, line?: number) => (line ? ['-g', `${filePath}:${line}`] : ['-g', filePath]);

export const EDITOR_CLIS: EditorCli[] = [
  { name: 'cursor', candidates: ['cursor', '/Applications/Cursor.app/Contents/Resources/app/bin/cursor'], buildArgs: gotoArgs },
  {
    name: 'code',
    candidates: [
      'code',
      '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code',
      '/usr/local/bin/code',
      '/opt/homebrew/bin/code',
    ],
    buildArgs: gotoArgs,
  },
  {
    name: 'zed',
    candidates: ['zed', '/Applications/Zed.app/Contents/MacOS/cli', '/opt/homebrew/bin/zed', '/usr/local/bin/zed'],
    buildArgs: (filePath, line) => [line ? `${filePath}:${line}` : filePath],
  },
];

export function validateOpenFileArgs(
  targetPath: unknown,
  line: unknown,
): { ok: true; path: string; line?: number } | { ok: false; error: string } {
  if (typeof targetPath !== 'string' || !targetPath || targetPath.includes('\0')) return { ok: false, error: '路径无效' };
  if (!path.isAbsolute(targetPath)) return { ok: false, error: '只支持绝对路径' };
  const normalized = path.normalize(targetPath);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(normalized);
  } catch {
    return { ok: false, error: '文件不存在' };
  }
  if (!stat.isFile()) return { ok: false, error: '目标不是文件' };
  const safeLine = typeof line === 'number' && Number.isSafeInteger(line) && line > 0 && line < 10_000_000 ? line : undefined;
  return safeLine === undefined ? { ok: true, path: normalized } : { ok: true, path: normalized, line: safeLine };
}

function resolveExecutable(candidates: string[], envPath = process.env.PATH ?? ''): string | null {
  const dirs = [...envPath.split(path.delimiter), '/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local/bin')].filter(Boolean);
  for (const c of candidates) {
    for (const option of path.isAbsolute(c) ? [c] : dirs.map((d) => path.join(d, c))) {
      try {
        fs.accessSync(option, fs.constants.X_OK);
        if (fs.statSync(option).isFile()) return option;
      } catch { /* next */ }
    }
  }
  return null;
}

export async function openFileAtLine(targetPath: unknown, line?: unknown): Promise<{ ok: boolean; error?: string }> {
  const v = validateOpenFileArgs(targetPath, line);
  if (!v.ok) return v;
  for (const editor of EDITOR_CLIS) {
    const bin = resolveExecutable(editor.candidates);
    if (!bin) continue;
    const ok = await new Promise<boolean>((resolve) => execFile(bin, editor.buildArgs(v.path, v.line), { timeout: 8000 }, (err) => resolve(!err)));
    if (ok) return { ok: true };
  }
  shell.showItemInFolder(v.path);
  return { ok: true };
}
