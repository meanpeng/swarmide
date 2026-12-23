import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AbsPath, DraftAttachment } from '@swarmide/shared';

export async function saveClipboardText(dataDir: string, id: string, text: unknown): Promise<DraftAttachment> {
  if (typeof text !== 'string' || !text.length) throw new Error('粘贴文本无效');
  const sizeBytes = Buffer.byteLength(text, 'utf8');
  if (sizeBytes > 20 * 1024 * 1024) throw new Error('粘贴文本超过 20 MB，请直接添加文件');
  const dir = path.join(dataDir, 'attachments');
  const file = path.join(dir, id + '.txt') as AbsPath;
  await mkdir(dir, { recursive: true });
  await writeFile(file, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  return { id, kind: 'file', name: '粘贴文本-' + Date.now() + '.txt', path: file, mimeType: 'text/plain', sizeBytes };
}
