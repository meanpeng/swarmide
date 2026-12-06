import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SeatId, TurnId } from '@swarmide/shared';
import { TurnChangeSummary } from './TurnChangeSummary';
import { makeBoardEvent, makeToolStep } from '../../test/componentTestHelpers';

const ev = makeBoardEvent({
  kind: 'agent_message', from: { kind: 'seat', seatId: 's' as SeatId }, turnId: 'turn-1' as TurnId, createdAt: 0,
  payload: {
    steps: [makeToolStep({ toolCallId: 'e1', name: 'Edit', toolKind: 'edit', title: 'Edit /r/a.ts', input: { file_path: '/r/a.ts', old_string: 'x', new_string: 'y\nz' } })],
  },
});

describe('TurnChangeSummary', () => {
  it('starts folded to one line and lists the files only when clicked', async () => {
    const onOpenDiff = vi.fn();
    render(<TurnChangeSummary turnEvents={[ev]} projectDir="/r" onOpenDiff={onOpenDiff} />);

    const toggle = screen.getByTestId('turn-change-summary-toggle');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveTextContent('已修改 1 个文件');
    expect(screen.queryByTestId('turn-change-summary-files')).not.toBeInTheDocument();

    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('turn-change-summary-files')).toHaveTextContent('a.ts');

    await userEvent.click(screen.getByTestId('turn-change-summary-open-diff'));
    expect(onOpenDiff).toHaveBeenCalledOnce();
  });
});
