import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  EXPERIENCE_LIMITS,
  type ExperienceCategory,
  type ExperienceCleanupResult,
  type ExperienceEntry,
  type ExperienceListResult,
  type ExperienceScope,
  type ExperienceSystemEventPayload,
  type ExperienceUpdatePatch,
} from '@swarmide/shared';
import type { BadgeProps } from '@/components/ui';
import { useSwarmActions } from '../../store/SwarmContext';
import { errorMessage } from '../shared';

export const EXPERIENCE_CATEGORIES: readonly ExperienceCategory[] = ['convention', 'pitfall', 'playbook', 'preference'] as const;

export const EXPERIENCE_CATEGORY_BADGE_VARIANT: Record<ExperienceCategory, NonNullable<BadgeProps['variant']>> = {
  convention: 'info',
  pitfall: 'warning',
  playbook: 'secondary',
  preference: 'outline',
};

export const EXPERIENCE_ACTION_LABEL: Record<ExperienceSystemEventPayload['action'], string> = {
  created: '新增',
  updated: '修订',
  expired: '标记过期',
};

const statusOrder = { pending: 0, active: 1, expired: 2 };

const sortExperienceEntries = (entries: readonly ExperienceEntry[]): ExperienceEntry[] =>
  [...entries].sort((a, b) =>
    a.status !== b.status
      ? statusOrder[a.status] - statusOrder[b.status]
      : a.pinned !== b.pinned
        ? a.pinned
          ? -1
          : 1
        : a.updatedAt !== b.updatedAt
          ? b.updatedAt - a.updatedAt
          : a.id.localeCompare(b.id),
  );

function mergeExperienceEntriesById(existing: readonly ExperienceEntry[], incoming: readonly ExperienceEntry[]): ExperienceEntry[] {
  const byId = new Map<string, ExperienceEntry>();
  for (const e of existing) byId.set(e.id, e);
  for (const e of incoming) byId.set(e.id, e);
  return [...byId.values()];
}

export const countCodePoints = (text: string): number => [...text].length;

export const parsePathsInput = (raw: string): string[] => [
  ...new Set(
    raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean),
  ),
];

export function buildExperienceUpdatePatch(
  original: ExperienceEntry,
  next: { category: ExperienceCategory; title: string; detail: string; paths: string[]; pinned: boolean },
): ExperienceUpdatePatch {
  const patch: ExperienceUpdatePatch = {};
  if (next.category !== original.category) patch.category = next.category;
  if (next.title !== original.title) patch.title = next.title;
  if (next.detail !== original.detail) patch.detail = next.detail;
  if (next.paths.length !== original.paths.length || next.paths.some((p, i) => p !== original.paths[i])) patch.paths = next.paths;
  if (next.pinned !== original.pinned) patch.pinned = next.pinned;
  return patch;
}

export function cleanupResultSignature(res: ExperienceCleanupResult): string {
  const actions = res.actions
    .map((a) => ({ kind: a.kind, keepId: a.keepId ?? null, removeIds: [...a.removeIds].sort() }))
    .sort((a, b) =>
      `${a.kind}:${a.keepId ?? ''}:${a.removeIds.join(',')}`.localeCompare(`${b.kind}:${b.keepId ?? ''}:${b.removeIds.join(',')}`),
    );
  return JSON.stringify({
    mergedCount: res.mergedCount,
    prunedExpiredCount: res.prunedExpiredCount,
    protectedPinnedCount: res.protectedPinnedCount,
    actions,
  });
}

export function validateExperienceDraft(input: {
  scope: ExperienceScope;
  seatHandle: string;
  title: string;
  detail: string;
  paths: string[];
}): string | null {
  if (input.scope === 'seat' && !input.seatHandle.trim()) return '请选择或填写归属成员名称';
  const titleLen = countCodePoints(input.title.trim());
  if (!titleLen) return '请填写经验标题';
  if (titleLen > EXPERIENCE_LIMITS.TITLE_MAX_LEN) return `标题不能超过 ${EXPERIENCE_LIMITS.TITLE_MAX_LEN} 字`;
  const detailLen = countCodePoints(input.detail.trim());
  if (!detailLen) return '请填写具体经验内容';
  if (detailLen > EXPERIENCE_LIMITS.DETAIL_MAX_LEN) return `内容不能超过 ${EXPERIENCE_LIMITS.DETAIL_MAX_LEN} 字`;
  if (input.paths.length > EXPERIENCE_LIMITS.MAX_PATHS) return `关联路径最多填写 ${EXPERIENCE_LIMITS.MAX_PATHS} 条`;
  return null;
}

export function formatExperienceTime(ts: number): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

interface QueryState {
  key: string | null;
  entries: ExperienceEntry[] | null;
  totalCount: number | null;
  hasMore: boolean;
  nextOffset: number;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
}
const EMPTY_QUERY: QueryState = {
  key: null,
  entries: null,
  totalCount: null,
  hasMore: false,
  nextOffset: 0,
  loading: false,
  loadingMore: false,
  error: null,
};

export function useExperienceQuery(
  queryKey: string | null,
  fetchPage: (offset: number) => Promise<ExperienceListResult>,
  refreshToken: unknown,
) {
  const [state, setState] = useState<QueryState>(EMPTY_QUERY);
  const seqRef = useRef(0);
  const depthRef = useRef<{ key: string | null; count: number }>({ key: null, count: 0 });

  const reload = useCallback(async () => {
    if (!queryKey) {
      seqRef.current++;
      depthRef.current = { key: null, count: 0 };
      setState(EMPTY_QUERY);
      return;
    }
    const seq = ++seqRef.current;
    const targetCount = depthRef.current.key === queryKey ? depthRef.current.count : 0;
    setState((prev) =>
      prev.key === queryKey
        ? { ...prev, loading: prev.entries === null, loadingMore: false, error: null }
        : { ...EMPTY_QUERY, key: queryKey, loading: true },
    );
    try {
      const first = await fetchPage(0);
      if (seqRef.current !== seq) return;
      let combined = first.entries;
      let totalCount = typeof first.totalCount === 'number' ? first.totalCount : combined.length;
      let hasMore = Boolean(first.hasMore);
      let nextOffset = first.entries.length;
      while (hasMore && targetCount > combined.length && nextOffset < totalCount) {
        const page = await fetchPage(nextOffset);
        if (seqRef.current !== seq) return;
        if (!page.entries.length) {
          hasMore = false;
          break;
        }
        combined = mergeExperienceEntriesById(combined, page.entries);
        totalCount = typeof page.totalCount === 'number' ? page.totalCount : combined.length;
        hasMore = Boolean(page.hasMore);
        nextOffset += page.entries.length;
      }
      depthRef.current = { key: queryKey, count: combined.length };
      setState({ key: queryKey, entries: combined, totalCount, hasMore, nextOffset, loading: false, loadingMore: false, error: null });
    } catch (err) {
      if (seqRef.current === seq) setState({ ...EMPTY_QUERY, key: queryKey, error: errorMessage(err) });
    }
  }, [queryKey, fetchPage]);

  const loadMore = useCallback(async () => {
    if (!queryKey || state.key !== queryKey || state.loading || state.loadingMore || !state.hasMore) return;
    const boundSeq = seqRef.current,
      offset = state.nextOffset;
    setState((prev) => (prev.key === queryKey ? { ...prev, loadingMore: true, error: null } : prev));
    try {
      const res = await fetchPage(offset);
      if (seqRef.current !== boundSeq) return;
      setState((prev) => {
        if (prev.key !== queryKey) return prev;
        const merged = mergeExperienceEntriesById(prev.entries ?? [], res.entries);
        depthRef.current = { key: queryKey, count: merged.length };
        return {
          ...prev,
          entries: merged,
          totalCount: typeof res.totalCount === 'number' ? res.totalCount : merged.length,
          hasMore: Boolean(res.hasMore),
          nextOffset: offset + res.entries.length,
          loadingMore: false,
          error: null,
        };
      });
    } catch (err) {
      if (seqRef.current === boundSeq)
        setState((prev) => (prev.key === queryKey ? { ...prev, loadingMore: false, error: errorMessage(err) } : prev));
    }
  }, [queryKey, state, fetchPage]);

  useEffect(() => {
    void reload();
  }, [reload, refreshToken]);

  const isBound = queryKey !== null && state.key === queryKey;
  const entries = useMemo(() => (isBound && state.entries ? sortExperienceEntries(state.entries) : []), [isBound, state.entries]);
  return {
    entries,
    rawLoaded: isBound && state.entries !== null,
    loading: queryKey !== null && (!isBound || state.loading),
    loadingMore: isBound && state.loadingMore,
    hasMore: isBound && state.hasMore,
    totalCount: isBound ? state.totalCount : null,
    error: isBound ? state.error : null,
    reload,
    loadMore,
  };
}

export function useExperienceCardActions(reload: () => Promise<void>) {
  const { setExperiencePinned, setExperienceStatus, deleteExperience, promoteExperience, pushNotice } = useSwarmActions();
  return {
    onTogglePin: async (e: ExperienceEntry) => {
      await setExperiencePinned(e.id, !e.pinned);
      await reload();
    },
    onToggleStatus: async (e: ExperienceEntry) => {
      await setExperienceStatus(e.id, e.status === 'active' ? 'expired' : 'active');
      await reload();
    },
    onDelete: async (e: ExperienceEntry) => {
      await deleteExperience(e.id);
      await reload();
    },
    onPromote: async (e: ExperienceEntry) => {
      await promoteExperience(e.id);
      pushNotice('info', `已将「${e.title}」提升为工作区公共经验。`);
      await reload();
    },
  };
}
