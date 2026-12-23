import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AssignmentId, DiffStats, DeliveryStatus, DeliverySummary, KernelClient, ReviewBlocker, TaskId } from '@swarmide/shared';
import type { BadgeProps } from '@/components/ui';
import { useSwarmControllers, useSwarmSelector } from '../store/SwarmContext';

export type DeliveryEntry = DeliverySummary;

export type DeliveryColumn = 'working' | 'in_review' | 'changes_requested' | 'accepted' | 'merge_unknown' | 'merged';

export const DELIVERY_COLUMNS: { id: DeliveryColumn; label: string }[] = [
  { id: 'working', label: '进行中' },
  { id: 'in_review', label: '审查中' },
  { id: 'changes_requested', label: '需修改' },
  { id: 'accepted', label: '待合入' },
  // Only rendered when non-empty: entries whose merge state could not be read.
  { id: 'merge_unknown', label: '合入状态未知' },
  { id: 'merged', label: '已合入' },
];

export const deliveryColumnOf = (status: DeliveryStatus): DeliveryColumn =>
  status === 'verifying' ? 'working' : status === 'arbitrating' || status === 'needs_user' ? 'changes_requested' : status;

export const isSubstateDeliveryStatus = (status: DeliveryStatus): boolean =>
  status === 'verifying' || status === 'arbitrating' || status === 'needs_user' || status === 'merge_unknown';

export const DELIVERY_STATUS_LABEL: Record<DeliveryStatus, string> = {
  working: '进行中',
  verifying: '检查中',
  in_review: '审查中',
  changes_requested: '需修改',
  arbitrating: '主控仲裁中',
  needs_user: '等你决定',
  accepted: '审查通过 · 待合入',
  merge_unknown: '已验收 · 合入状态未知',
  merged: '已合入',
};

export const DELIVERY_STATUS_BADGE_VARIANT: Record<DeliveryStatus, BadgeProps['variant']> = {
  working: 'info',
  verifying: 'info',
  in_review: 'secondary',
  changes_requested: 'warning',
  arbitrating: 'warning',
  needs_user: 'destructive',
  accepted: 'success',
  merge_unknown: 'secondary',
  merged: 'muted',
};

export const openBlockerCount = (d: DeliveryEntry): number =>
  d.status === 'accepted' || d.status === 'merged' || d.status === 'merge_unknown' ? 0 : d.blockers.length;

/**
 * Who raised a blocker, when that is certain. `blockers` merges every reviewer of the round, while the summary names
 * only the latest one, so a blocker missing from that verdict has no known author here.
 */
export function blockerAuthor(d: DeliveryEntry, blocker: ReviewBlocker): string | undefined {
  const v = d.latestVerdict;
  const same = (b: ReviewBlocker) =>
    b.file === blocker.file && b.line === blocker.line && b.why === blocker.why && b.repro === blocker.repro;
  return v?.verdict === 'changes_requested' && v.blockers.some(same) ? v.checkerHandle : undefined;
}

export function groupDeliveries(list: DeliveryEntry[]): Record<DeliveryColumn, DeliveryEntry[]> {
  const out: Record<DeliveryColumn, DeliveryEntry[]> = {
    working: [],
    in_review: [],
    changes_requested: [],
    accepted: [],
    merge_unknown: [],
    merged: [],
  };
  for (const d of list) out[deliveryColumnOf(d.status)].push(d);
  for (const col of Object.values(out)) col.sort((a, b) => b.updatedAt - a.updatedAt);
  return out;
}

const EMPTY_DELIVERIES: DeliverySummary[] = [];
const NO_UNLISTED: ReadonlySet<AssignmentId> = new Set();

/** A full response supplies candidate Git details; the summary-only response owns fallback status and findings. */
interface CachedList {
  full: DeliverySummary[] | null;
  summary: DeliverySummary[] | null;
  revision: string;
  error: string | null;
}

interface ListScope {
  value: CachedList | null;
  latest?: symbol;
}

const listCacheByClient = new WeakMap<KernelClient, Map<TaskId, ListScope>>();
const DELIVERY_EVENT_KINDS = new Set(['handoff', 'review_request', 'review_verdict', 'gate', 'system']);

function listScope(client: KernelClient, taskId: TaskId): ListScope {
  let byTask = listCacheByClient.get(client);
  if (!byTask) listCacheByClient.set(client, (byTask = new Map()));
  let scope = byTask.get(taskId);
  if (!scope) byTask.set(taskId, (scope = { value: null }));
  return scope;
}

export interface DeliveriesState {
  taskId: TaskId | null;
  deliveries: DeliveryEntry[];
  /** Entries for which no full response has supplied matching candidate details. */
  unlisted: ReadonlySet<AssignmentId>;
  loaded: boolean;
  listError: { message: string; stale: boolean } | null;
  refresh: () => Promise<void>;
}

export function useDeliveries(): DeliveriesState {
  const client = useSwarmSelector((s) => s.client);
  const ctl = useSwarmControllers();
  const taskId = useSwarmSelector((s) => s.snapshot?.task.id ?? null);
  const assignments = useSwarmSelector((s) => s.snapshot?.assignments);
  const worktrees = useSwarmSelector((s) => s.snapshot?.worktrees);
  const boardEvents = useSwarmSelector((s) => s.boardEvents);
  const scope = client && taskId ? listScope(client, taskId) : null;
  const [local, setLocal] = useState<{ scope: ListScope; value: CachedList } | null>(null);
  const mountedScope = useRef(scope);
  mountedScope.current = scope;
  useEffect(() => {
    mountedScope.current = scope;
    return () => {
      if (mountedScope.current === scope) mountedScope.current = null;
    };
  }, [scope]);

  const revision = (assignments ?? []).map((a) => `${a.id}:${a.state}:${a.reviewRound}:${a.updatedAt}`).join(',');
  const worktreeRevision = (worktrees ?? []).map((w) => `${w.headSha ?? ''}:${w.state}`).join(',');
  const lastRelevantSeq = boardEvents.findLast((e) => e.taskId === taskId && DELIVERY_EVENT_KINDS.has(e.kind))?.seq;

  const refresh = useCallback(async () => {
    if (!scope || !taskId) return;
    const token = Symbol();
    scope.latest = token;
    const previous = scope.value;
    const publish = (value: CachedList) => {
      if (scope.latest !== token) return;
      scope.value = value;
      if (mountedScope.current === scope) setLocal({ scope, value });
    };
    const loadSummary = () => ctl.git.listDeliveries({ taskId, summaryOnly: true }).catch(() => null);
    let pendingSummary: Promise<DeliverySummary[] | null> | undefined;
    let fullSettled = false;
    // Existing views see updated workflow status promptly, even while the full response waits on Git.
    if (previous && previous.revision !== revision) {
      pendingSummary = loadSummary().then((summary) => {
        if (summary && !fullSettled) publish({ full: previous.full, summary, revision, error: previous.error });
        return summary;
      });
    }
    try {
      const full = await ctl.git.listDeliveries({ taskId });
      fullSettled = true;
      publish({ full, summary: null, revision, error: null });
    } catch (err) {
      fullSettled = true;
      const summary = (await (pendingSummary ?? loadSummary())) ?? previous?.summary ?? null;
      publish({ full: previous?.full ?? null, summary, revision, error: err instanceof Error ? err.message : String(err) });
    }
  }, [scope, ctl, taskId, revision]);

  useEffect(() => {
    void refresh();
  }, [refresh, lastRelevantSeq, worktreeRevision]);

  const current = local?.scope === scope && local.value === scope?.value ? local.value : scope?.value;
  const full = current?.full;
  const summary = current?.summary;
  const error = current?.error;
  const { deliveries, unlisted } = useMemo(() => {
    if (!summary) return { deliveries: error ? EMPTY_DELIVERIES : (full ?? EMPTY_DELIVERIES), unlisted: NO_UNLISTED };
    const evidence = new Map((full ?? []).map((row) => [row.assignmentId, row]));
    const unlisted = new Set<AssignmentId>();
    const deliveries = summary.map((row) => {
      const prior = evidence.get(row.assignmentId);
      if (prior && prior.deliverySha === row.deliverySha && prior.reviewRound === row.reviewRound)
        return prior.diffStats ? { ...row, diffStats: prior.diffStats } : row;
      unlisted.add(row.assignmentId);
      return row;
    });
    return { deliveries, unlisted };
  }, [full, summary, error]);
  const listError = error ? { message: error, stale: full !== null && summary !== null } : null;
  return { taskId, deliveries, unlisted, loaded: Boolean(current) || !scope, listError, refresh };
}

export const formatDiffStats = ({ files, additions, deletions }: DiffStats): string => `${files} 文件 +${additions} -${deletions}`;
