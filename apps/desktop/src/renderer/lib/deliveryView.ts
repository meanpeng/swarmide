import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DiffStats, DeliveryStatus, DeliverySummary, TaskId } from '@swarmide/shared';
import type { BadgeProps } from '@/components/ui';
import { useSwarmSelector } from '../store/SwarmContext';

export type DeliveryColumn = 'working' | 'in_review' | 'changes_requested' | 'accepted' | 'merged';

export const DELIVERY_COLUMNS: { id: DeliveryColumn; label: string }[] = [
  { id: 'working', label: '进行中' },
  { id: 'in_review', label: '审查中' },
  { id: 'changes_requested', label: '需修改' },
  { id: 'accepted', label: '待合入' },
  { id: 'merged', label: '已合入' },
];

export const deliveryColumnOf = (status: DeliveryStatus): DeliveryColumn =>
  status === 'escalated' ? 'changes_requested' : status;

export const DELIVERY_STATUS_LABEL: Record<DeliveryStatus, string> = {
  working: '进行中', in_review: '审查中', changes_requested: '需修改',
  escalated: '已升级 · 等你决定', accepted: '审查通过 · 待合入', merged: '已合入',
};

export const DELIVERY_STATUS_BADGE_VARIANT: Record<DeliveryStatus, BadgeProps['variant']> = {
  working: 'info', in_review: 'secondary', changes_requested: 'warning',
  escalated: 'destructive', accepted: 'success', merged: 'muted',
};

export const openBlockerCount = (d: DeliverySummary): number =>
  d.status === 'accepted' || d.status === 'merged' ? 0 : d.blockers.length;

export function groupDeliveries(list: DeliverySummary[]): Record<DeliveryColumn, DeliverySummary[]> {
  const out: Record<DeliveryColumn, DeliverySummary[]> = { working: [], in_review: [], changes_requested: [], accepted: [], merged: [] };
  for (const d of list) out[deliveryColumnOf(d.status)].push(d);
  for (const col of Object.values(out)) col.sort((a, b) => b.updatedAt - a.updatedAt);
  return out;
}

const DELIVERY_EVENT_KINDS = new Set(['handoff', 'review_request', 'review_verdict', 'gate', 'system']);

export function useDeliveries(): { taskId: TaskId | null; deliveries: DeliverySummary[]; loaded: boolean; refresh: () => Promise<void> } {
  const client = useSwarmSelector((s) => s.client);
  const snapshot = useSwarmSelector((s) => s.snapshot);
  const boardEvents = useSwarmSelector((s) => s.boardEvents);
  const taskId = snapshot?.task.id ?? null;
  const [state, setState] = useState<{ taskId: TaskId | null; list: DeliverySummary[]; loaded: boolean }>({ taskId: null, list: [], loaded: false });
  const reqRef = useRef(0);

  const refresh = useCallback(async () => {
    if (!client || !taskId) {
      setState({ taskId, list: [], loaded: true });
      return;
    }
    const req = ++reqRef.current;
    try {
      const list = await client.call('delivery/list', { taskId });
      if (reqRef.current === req) setState({ taskId, list, loaded: true });
    } catch {
      if (reqRef.current === req) setState((prev) => ({ taskId, list: prev.taskId === taskId ? prev.list : [], loaded: true }));
    }
  }, [client, taskId]);

  const signature = useMemo(() => {
    let last = 0, n = 0;
    for (const e of boardEvents) {
      if (e.taskId === taskId && DELIVERY_EVENT_KINDS.has(e.kind)) {
        n++;
        if (e.seq > last) last = e.seq;
      }
    }
    return `${n}|${last}|${(snapshot?.worktrees ?? []).map((w) => `${w.headSha ?? ''}:${w.state}`).join(',')}`;
  }, [boardEvents, snapshot?.worktrees, taskId]);

  useEffect(() => { void refresh(); }, [refresh, signature]);

  const current = state.taskId === taskId;
  return { taskId, deliveries: current ? state.list : [], loaded: current && state.loaded, refresh };
}

export const formatDiffStats = ({ files, additions, deletions }: DiffStats): string => `${files} 文件 +${additions} -${deletions}`;
