import type { DiffStats } from '@swarmide/shared';
import { gitExec } from './git';

export async function readDiffStats(repo: string, ...revisions: string[]): Promise<DiffStats | null> {
  const result = await gitExec(repo, ['diff', '--no-ext-diff', '--numstat', '-z', ...revisions, '--']);
  if (result.code !== 0) return null;
  const stats: DiffStats = { files: 0, additions: 0, deletions: 0 };
  const entries = result.stdout.split('\0');
  for (let i = 0; i < entries.length - 1; i++) {
    const match = /^(\d+|-)\t(\d+|-)\t/.exec(entries[i]!);
    if (!match) return null;
    stats.files++;
    stats.additions += match[1] === '-' ? 0 : Number(match[1]);
    stats.deletions += match[2] === '-' ? 0 : Number(match[2]);
    // Renames and copies leave the path empty and append two NUL-delimited paths.
    if (match[0].length === entries[i]!.length) i += 2;
  }
  return stats;
}
