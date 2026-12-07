import type { TaskSnapshot } from '@swarmide/shared';
import type { AttentionItem } from '@swarmide/shared/v5';

type Gate = Extract<AttentionItem, { source: 'gate' }>;
export const approvalDetails = (snapshot: TaskSnapshot) =>
  snapshot.attention.flatMap((item) => item.source === 'approval' ? [item.detail] : []);
export const gatesInLane = (snapshot: TaskSnapshot, lane: Gate['lane']): Gate[] =>
  snapshot.attention.filter((item): item is Gate => item.source === 'gate' && item.lane === lane);
