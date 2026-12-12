import path from 'node:path';
import {
  EXPERIENCE_LIMITS,
  type ExperienceCategory,
  type ExperienceEntry,
  type ExperienceScope,
  type ExperienceSnapshot,
  type ExperienceStatus,
} from '@swarmide/shared';
import { KernelError } from '../errors';
import { sanitizeExperienceText } from '../util/redact';

export const CATEGORIES = new Set<ExperienceCategory>(['convention', 'pitfall', 'playbook', 'preference']);
export const SCOPES = new Set<ExperienceScope>(['shared', 'seat']);
export const STATUSES = new Set<ExperienceStatus>(['pending', 'active', 'expired']);
const MAX_PATH_LEN = 200;

export const snapOf = (e: ExperienceEntry): ExperienceSnapshot => ({
  scope: e.scope,
  memberId: e.memberId ?? null,
  seatHandle: e.seatHandle,
  category: e.category,
  title: e.title,
  detail: e.detail,
  paths: [...e.paths],
  status: e.status,
  pinned: e.pinned,
});

export const snapsEqual = (a: ExperienceSnapshot, b: ExperienceSnapshot) =>
  a.scope === b.scope &&
  a.memberId === b.memberId &&
  (a.memberId != null || a.seatHandle === b.seatHandle) &&
  a.category === b.category &&
  a.title === b.title &&
  a.detail === b.detail &&
  a.status === b.status &&
  a.pinned === b.pinned &&
  a.paths.length === b.paths.length &&
  a.paths.every((p, i) => p === b.paths[i]);

export function sanitizePaths(paths: unknown): string[] {
  if (!Array.isArray(paths)) return [];
  const seen = new Set<string>(),
    out: string[] = [];
  for (const raw of paths) {
    if (typeof raw !== 'string') continue;
    if (/[\r\n\0\x00-\x1f\x7f]/.test(raw)) throw new KernelError('bad_request', '关联路径不能包含换行或控制字符');
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (path.isAbsolute(trimmed) || trimmed.startsWith('~') || /^[a-zA-Z]:[\\/]/.test(trimmed))
      throw new KernelError('bad_request', `关联路径必须为工作区内相对路径：${trimmed}`);
    const norm = trimmed.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
    if (!norm) continue;
    if (norm.split('/').some((s) => s === '..' || s === '.'))
      throw new KernelError('bad_request', `关联路径不允许包含 .. 或 . 目录段：${trimmed}`);
    if ([...norm].length > MAX_PATH_LEN) throw new KernelError('bad_request', `单条关联路径长度不能超过 ${MAX_PATH_LEN} 字符`);
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
      if (out.length >= EXPERIENCE_LIMITS.MAX_PATHS) break;
    }
  }
  return out;
}

export function checkEnum<T extends string>(v: unknown, set: Set<T>, label: string): T {
  if (typeof v !== 'string' || !set.has(v as T)) throw new KernelError('bad_request', `无效的${label}：${String(v)}`);
  return v as T;
}

export function checkText(raw: unknown, max: number, label: string, singleLine: boolean): string {
  const sanitized = typeof raw === 'string' ? sanitizeExperienceText(raw) : '';
  const s = singleLine ? sanitized.replace(/\s+/g, ' ').trim() : sanitized.trim();
  if (!s) throw new KernelError('bad_request', `${label}不能为空`);
  if ([...s].length > max) throw new KernelError('bad_request', `${label}不能超过 ${max} 字（当前 ${[...s].length} 字）`);
  return s;
}

export function validateExperiencePatch(
  raw: Record<string, unknown>,
  allowAdmin: boolean,
): Partial<Pick<ExperienceEntry, 'category' | 'title' | 'detail' | 'paths' | 'status' | 'pinned'>> {
  const clean: Partial<Pick<ExperienceEntry, 'category' | 'title' | 'detail' | 'paths' | 'status' | 'pinned'>> = {};
  if (raw.category !== undefined) clean.category = checkEnum(raw.category, CATEGORIES, '经验分类');
  if (raw.title !== undefined) clean.title = checkText(raw.title, EXPERIENCE_LIMITS.TITLE_MAX_LEN, '经验标题', true);
  if (raw.detail !== undefined) clean.detail = checkText(raw.detail, EXPERIENCE_LIMITS.DETAIL_MAX_LEN, '经验详细说明', false);
  if (raw.paths !== undefined) clean.paths = sanitizePaths(raw.paths);
  if (allowAdmin && raw.status !== undefined) clean.status = checkEnum(raw.status, STATUSES, '经验状态');
  if (allowAdmin && raw.pinned !== undefined) clean.pinned = Boolean(raw.pinned);
  return clean;
}

export function mergeDetailsLosslessly(keep: string, dup: string): { merged: string; distinct: boolean } | null {
  const nk = keep.replace(/\r\n/g, '\n').trim(),
    nd = dup.replace(/\r\n/g, '\n').trim();
  if (!nd || nk === nd) return { merged: keep, distinct: false };
  const combined = `${keep.trim()}\n补充：${dup.trim()}`;
  return [...combined].length <= EXPERIENCE_LIMITS.DETAIL_MAX_LEN ? { merged: combined, distinct: true } : null;
}
