import { useCallback, useEffect, useRef, useState } from 'react';
import {
  parseGatePayload,
  type BoardSeq, type FieldRecordBatchGatePayload, type ProfileUpdateProposalPayload, type TaskId,
} from '@swarmide/shared';
import { useShallowSwarm } from '../useShallowSelector';

type TalentGate = FieldRecordBatchGatePayload | ProfileUpdateProposalPayload;

/**
 * 时间线里的确认卡可能来自较早的分页，刷新快照只会更新最近一页的 boardEvents。
 * 这里按同一序号取权威版本：快照里的待处理卡（pendingTalentGates）优先；
 * 快照显示已不再待处理、或调用方显式要求时，按序号精确拉取这一条事件。
 */
export function useAuthoritativeTalentGate<T extends TalentGate>(
  taskId: TaskId, seq: BoardSeq, payload: T,
): { payload: T; refetch: () => Promise<boolean>; applyResolved: (next: T) => void } {
  const { client, pendingTalentGates } = useShallowSwarm((s) => ({
    client: s.client,
    pendingTalentGates: s.snapshot?.task.id === taskId ? s.snapshot.pendingTalentGates : undefined,
  }));
  // 精确拉取或决定接口回包得到的版本，只在 boardEvents 里的那份没变时有效，一旦收到推送就以推送为准。
  const [fetched, setFetched] = useState<{ basis: T; payload: T } | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const parseSame = useCallback((raw: unknown): T | null => {
    const gate = parseGatePayload(raw);
    return gate && gate.type === payload.type ? (gate as T) : null;
  }, [payload.type]);

  const fromSnapshot = (() => {
    const ev = pendingTalentGates?.find((e) => e.seq === seq);
    return ev ? parseSame(ev.payload) : null;
  })();

  const refetch = useCallback(async (): Promise<boolean> => {
    if (!client) return false;
    const page = await client.call('board/page', { taskId, beforeSeq: (seq + 1) as BoardSeq, limit: 1 });
    const ev = page.find((e) => e.seq === seq);
    const gate = ev ? parseSame(ev.payload) : null;
    if (gate && mountedRef.current) setFetched({ basis: payload, payload: gate });
    return gate !== null;
  }, [client, taskId, seq, payload, parseSame]);

  /** 决定接口成功后直接用回包把卡片切到终态，不依赖推送或快照刷新。 */
  const applyResolved = useCallback((next: T) => {
    if (mountedRef.current) setFetched({ basis: payload, payload: next });
  }, [payload]);

  // 快照支持待处理卡列表、却已不含这张仍显示待处理的卡：说明它已在别处处理，取回最终状态。
  const staleResolved = payload.status === 'pending' && pendingTalentGates !== undefined && !fromSnapshot;
  useEffect(() => {
    if (staleResolved) void refetch().catch(() => false);
  }, [staleResolved, refetch]);

  if (payload.status !== 'pending') return { payload, refetch, applyResolved };
  const validFetched = fetched && fetched.basis === payload ? fetched.payload : null;
  if (validFetched && validFetched.status !== 'pending') return { payload: validFetched, refetch, applyResolved };
  return { payload: fromSnapshot ?? validFetched ?? payload, refetch, applyResolved };
}
