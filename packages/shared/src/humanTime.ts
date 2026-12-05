/** Plain-language local-time formatting shared by kernel system texts and the desktop UI. */
import type { EpochMs } from './core';

const pad2 = (n: number): string => String(n).padStart(2, '0');

function dayStart(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/**
 * User-local, human format: the clock is prefixed with `今天` / `明天` / `昨天`, otherwise `12月3日 14:40`
 * (with the year when it differs from `now`'s year). Never an ISO string.
 */
export function formatLocalDateTime(at: EpochMs, now: EpochMs = Date.now()): string {
  const d = new Date(at);
  const clock = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const dayDiff = Math.round((dayStart(d) - dayStart(new Date(now))) / 86_400_000);
  if (dayDiff === 0) return `今天 ${clock}`;
  if (dayDiff === 1) return `明天 ${clock}`;
  if (dayDiff === -1) return `昨天 ${clock}`;
  const year = d.getFullYear() === new Date(now).getFullYear() ? '' : `${d.getFullYear()}年`;
  return `${year}${d.getMonth() + 1}月${d.getDate()}日 ${clock}`;
}

/** Bare local clock `14:40`. */
export function formatLocalClock(at: EpochMs): string {
  const d = new Date(at);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** Commit reference for people: the kernel's `no-git-commit` placeholder becomes plain words, real SHAs are shortened. */
export function formatCommitRef(sha: string | null | undefined): string {
  if (!sha || sha === 'no-git-commit') return '未提交（非 Git 目录）';
  return sha.slice(0, 8);
}
