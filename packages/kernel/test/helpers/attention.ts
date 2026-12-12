import type { AttentionItem, TaskSnapshot } from '@swarmide/shared';

type Gate = Extract<AttentionItem, { source: 'gate' }>;
export const approvalDetails = (snapshot: TaskSnapshot) =>
  snapshot.attention.flatMap((item) => (item.source === 'approval' ? [item.detail] : []));
export const gatesInLane = (snapshot: TaskSnapshot, lane: Gate['lane']): Gate[] =>
  snapshot.attention.filter((item): item is Gate => item.source === 'gate' && item.lane === lane);
