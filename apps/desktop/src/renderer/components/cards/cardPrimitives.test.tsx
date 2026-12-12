import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { DecisionCardHeader } from './cardPrimitives';

describe('DecisionCardHeader', () => {
  it('says the card waits on the user unless the card brings its own status or controls', () => {
    const { rerender } = render(
      <DecisionCardHeader icon={null} tone="info" title="招聘计划审批" detail="2 名成员" description="先招两人" pending />,
    );
    const header = screen.getByTestId('decision-card-header');
    expect(header).toHaveTextContent('招聘计划审批2 名成员先招两人需要你决定');
    rerender(<DecisionCardHeader icon={null} tone="info" title="合入预览与确认" pending aside={<button type="button">刷新预览</button>} />);
    expect(screen.queryByTestId('decision-card-pending')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '刷新预览' })).toBeInTheDocument();
  });
});
