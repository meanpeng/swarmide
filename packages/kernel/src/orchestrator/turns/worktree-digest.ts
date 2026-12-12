import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AbsPath } from '@swarmide/shared';
import { KernelError } from '../../errors';
import { gitExec } from '../../worktree/git';
import { hashWorkingTreeFile } from '../../worktree/workspace';

/** Content digest of a worktree's HEAD, index, status and dirty files; checkpoint state tokens compare these before a rollback. */
export async function digestWorktreeState(wtPath: AbsPath): Promise<string> {
  if (!fs.existsSync(wtPath)) return 'missing';
  const [headRes, statusRes, unmergedRes] = await Promise.all([
    gitExec(wtPath, ['rev-parse', '--verify', '--quiet', 'HEAD']),
    gitExec(wtPath, ['status', '--porcelain=v1', '-uall', '-z']),
    gitExec(wtPath, ['ls-files', '-u', '-z']),
  ]);
  const head = headRes.code === 0 ? headRes.stdout.trim() : 'no-head';
  const indexRes =
    head !== 'no-head'
      ? await gitExec(wtPath, ['diff', '--cached', '--raw', '-z', '--no-abbrev'])
      : await gitExec(wtPath, ['ls-files', '--stage', '-z']);
  const rawStatus = statusRes.code === 0 ? statusRes.stdout : null;
  const rawIndex = indexRes.code === 0 ? indexRes.stdout : null;
  const rawUnmerged = unmergedRes.code === 0 ? unmergedRes.stdout : null;
  if (rawStatus === null || rawIndex === null || rawUnmerged === null) {
    throw new KernelError('conflict', '无法读取工作树 Git 状态，已中止操作以避免覆盖未确认改动');
  }
  const tokens = rawStatus.split('\0').filter(Boolean);
  const fileDigests: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i]!;
    if (entry.length < 4) continue;
    const [x, y] = [entry[0]!, entry[1]!];
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') i++;
    const rel = entry.slice(3);
    fileDigests.push(`${rel}:${hashWorkingTreeFile(path.join(wtPath, rel))}`);
  }
  return crypto
    .createHash('sha256')
    .update(JSON.stringify([head, rawStatus, rawIndex, rawUnmerged, fileDigests]))
    .digest('hex')
    .slice(0, 32);
}
