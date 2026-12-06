import { memo } from 'react';
import type { Seat } from '@swarmide/shared';
import { SeatAvatar } from '../lib/avatars';
import { useOptionalSwarmSelector, useOptionalSwarmStore } from '../store/SwarmContext';

function findSeatByHandle(seats: Seat[] | undefined, rawHandle: string): Seat | null {
  if (!seats || seats.length === 0) return null;
  const handle = rawHandle.trim();
  if (!handle) return null;
  const isLeadAlias = handle === '主控' || handle === '主理';
  const match = (s: Seat) => s.handle === handle || (isLeadAlias && s.role === 'lead');
  return seats.find((s) => s.lifecycle !== 'dismissed' && match(s)) ?? seats.find(match) ?? null;
}

const isSameMentionSeat = (a: Seat | null, b: Seat | null): boolean =>
  a === b || (Boolean(a && b) && a!.id === b!.id && a!.handle === b!.handle && a!.role === b!.role && a!.runtime === b!.runtime && a!.lifecycle === b!.lifecycle);

export const SeatMention = memo(function SeatMention({
  token,
  interactive = true,
}: {
  token: string;
  interactive?: boolean;
}) {
  const handle = token.startsWith('@') ? token.slice(1) : token;
  const store = useOptionalSwarmStore();
  const seat = useOptionalSwarmSelector(
    (state) => findSeatByHandle(state.snapshot?.seats, handle),
    null,
    isSameMentionSeat,
  );

  if (!seat) {
    return (
      <span data-testid="markdown-mention" className="font-medium text-info-subtle-foreground">
        {token}
      </span>
    );
  }

  const label = (
    <>
      <SeatAvatar handle={seat.handle} size={15} runtime={seat.runtime} shape="circle" />
      <span>{token}</span>
    </>
  );

  if (!interactive || !store) {
    return (
      <span
        data-testid="markdown-mention"
        data-seat-id={seat.id}
        className="inline-flex items-center gap-1 align-middle font-medium text-info-subtle-foreground"
      >
        {label}
      </span>
    );
  }

  const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();
    store.actions.setPrimaryNav('task');
    store.actions.setCenterTab('chat');
    store.actions.setFocusSeatId(seat.role === 'lead' ? null : seat.id);
  };

  return (
    <button
      type="button"
      data-testid="markdown-mention"
      data-seat-id={seat.id}
      onClick={handleClick}
      title={seat.role === 'lead' ? '点击回到主控会话' : `点击跳转到 @${seat.handle} 的会话`}
      className="inline-flex cursor-pointer items-center gap-1 rounded-full px-1 py-0 align-middle font-medium text-info-subtle-foreground transition-colors hover:bg-info/12 hover:text-info focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
    >
      {label}
    </button>
  );
});
