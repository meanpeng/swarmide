import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import type { BoardEvent } from '@swarmide/shared';
import { CompactCollabEvent } from './CompactCollabEvent';
import { MemberWorkCard } from './MemberWorkCard';

function event(kind: BoardEvent['kind'], body: string, payload: unknown = null): BoardEvent {
  return {
    taskId: 't' as never,
    seq: 7 as never,
    kind,
    from: { kind: 'seat', seatId: 'dev' as never },
    to: ['reviewer' as never],
    body,
    refs: [],
    fromSnapshot: null,
    payload,
    turnId: null,
    createdAt: 0,
  } as BoardEvent;
}

describe('member view: what other agents send sits on the right', () => {
  it('marks an incoming review request and right-aligns it', () => {
    render(
      <CompactCollabEvent
        ev={event('review_request', '请审查', { round: 2, sha: '3045c86aaaa' })}
        handleOf={() => 'kernel-dev'}
        isHighlighted={false}
        incoming
      />,
    );
    const row = screen.getByTestId('compact-review_request');
    expect(row).toHaveAttribute('data-incoming', 'true');
    expect(row.parentElement).toHaveClass('justify-end');
  });

  it('keeps the member’s own collaboration events on the left', () => {
    render(
      <CompactCollabEvent
        ev={event('review_request', '请审查', { round: 1 })}
        handleOf={() => 'kernel-dev'}
        isHighlighted={false}
      />,
    );
    expect(screen.getByTestId('compact-review_request')).not.toHaveAttribute('data-incoming');
  });

  it('lays out another agent’s message as a right-side bubble', () => {
    render(
      <MemberWorkCard
        ev={event('agent_message', '这是给你的说明')}
        senderSeatId={'dev' as never}
        handle="kernel-dev"
        backend="codex"
        modelId="gpt-5"
        runtime="idle"
        isHighlighted={false}
        onOpenDrawer={() => {}}
        recipientHandle="reviewer"
        incoming
      />,
    );
    const card = screen.getByTestId('member-work-card-7');
    expect(card).toHaveAttribute('data-incoming', 'true');
    expect(card).toHaveClass('items-end');
    expect(card).toHaveTextContent('→ @reviewer');
    expect(within(card).getByRole('button')).toHaveClass('max-w-full');
    expect(within(card).getByText('kernel-dev')).toHaveClass('truncate');
    expect(within(card).getByText('→ @reviewer')).toHaveClass('truncate');
    expect(within(card).getByTitle('@reviewer')).toHaveTextContent('→ @reviewer');
    expect(within(card).getByText('这是给你的说明').closest('.max-w-\\[76\\%\\]')).toBeInTheDocument();
  });
});
