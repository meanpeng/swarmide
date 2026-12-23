import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { AssignmentState } from '@swarmide/shared';
import { StageTrack } from './StageTrack';

afterEach(cleanup);

describe('StageTrack', () => {
  it.each<[AssignmentState, string]>([
    ['working', '实现'],
    ['changes_requested', '实现'],
    ['verifying', '检查'],
    ['in_review', '审查'],
    ['arbitrating', '审查'],
    ['needs_user', '审查'],
  ])('places %s at %s', (state, stage) => {
    render(<StageTrack state={state} waitingOnUser={false} />);
    expect(screen.getByRole('img', { name: new RegExp(`：${stage}$`) })).toBeInTheDocument();
  });

  it.each<AssignmentState>(['accepted', 'cancelled'])('shows nothing once %s', (state) => {
    const { container } = render(<StageTrack state={state} waitingOnUser={false} />);
    expect(container).toBeEmptyDOMElement();
  });
});
