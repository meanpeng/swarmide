import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { fixtureAssignments } from '../../test/fixtures/contractV5';
import { MemberBrief } from './MemberBrief';
import { currentAssignmentOf } from './mainline';

const [accepted, open] = fixtureAssignments as [(typeof fixtureAssignments)[0], (typeof fixtureAssignments)[0]];

describe('member brief (V1 R-UI-5)', () => {
  it('pins the open assignment only: accepted and cancelled ones are history', () => {
    expect(currentAssignmentOf(fixtureAssignments, open.authorSeatId)?.id).toBe(open.id);
    expect(currentAssignmentOf(fixtureAssignments, accepted.authorSeatId)).toBeNull();
    expect(currentAssignmentOf([{ ...open, state: 'cancelled' }], open.authorSeatId)).toBeNull();
  });

  it('shows the title and the round from the projection, and opens the brief on the board', async () => {
    const onOpen = vi.fn();
    render(<MemberBrief assignment={open} leadHandle="主控" onOpen={onOpen} />);
    const brief = screen.getByTestId('member-brief');
    expect(brief).toHaveTextContent('任务书');
    expect(brief).toHaveTextContent(open.title);
    expect(brief).toHaveTextContent('第 2 轮 · 审查中');
    await userEvent.click(screen.getByRole('button', { name: '查看' }));
    expect(onOpen).toHaveBeenCalledOnce();
  });

  it('a just-briefed assignment has no round yet, and no jump without a handoff', () => {
    render(<MemberBrief assignment={{ ...open, state: 'working', reviewRound: 0, rounds: [], handoffSeq: null }} leadHandle="主控" />);
    expect(screen.getByTestId('member-brief')).toHaveTextContent('进行中');
    expect(screen.getByTestId('member-brief')).not.toHaveTextContent('轮');
    expect(screen.queryByRole('button', { name: '查看' })).not.toBeInTheDocument();
  });
});
