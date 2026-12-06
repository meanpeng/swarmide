import { useCallback, useEffect, useState } from 'react';
import {
  parseGatePayload,
  type BoardSeq, type FieldRecordBatchGatePayload, type ProfileUpdateProposalPayload, type TaskId,
} from '@swarmide/shared';
import { useMountedRef } from '../shared';
import { useShallowSwarm } from '../useShallowSelector';

type TalentGate = FieldRecordBatchGatePayload | ProfileUpdateProposalPayload;

export function useAuthoritativeTalentGate<T extends TalentGate>(
  taskId: TaskId, seq: BoardSeq, payload: T,
): { payload: T; refetch: () => Promise<boolean>; applyResolved: (next: T) => void } {
  const { client, pendingTalentGates } = useShallowSwarm((s) => ({
    client: s.client,
    pendingTalentGates: s.snapshot?.task.id === taskId ? s.snapshot.pendingTalentGates : undefined,
  }));
  const [fetched, setFetched] = useState<{ basis: T; payload: T } | null>(null);
  const mountedRef = useMountedRef();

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
  }, [client, taskId, seq, payload, parseSame, mountedRef]);

  const applyResolved = useCallback((next: T) => {
    if (mountedRef.current) setFetched({ basis: payload, payload: next });
  }, [payload, mountedRef]);

  const staleResolved = payload.status === 'pending' && pendingTalentGates !== undefined && !fromSnapshot;
  useEffect(() => {
    if (staleResolved) void refetch().catch(() => false);
  }, [staleResolved, refetch]);

  if (payload.status !== 'pending') return { payload, refetch, applyResolved };
  const validFetched = fetched && fetched.basis === payload ? fetched.payload : null;
  if (validFetched && validFetched.status !== 'pending') return { payload: validFetched, refetch, applyResolved };
  return { payload: fromSnapshot ?? validFetched ?? payload, refetch, applyResolved };
}
