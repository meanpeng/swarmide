import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { TurnFiles } from '@swarmide/shared';
import { TurnFilesList, TurnFilesStat } from './TurnChangeSummary';

describe('turn file changes', () => {
  it('renders nothing when file changes are unavailable instead of showing an unknown placeholder', () => {
    const files = { status: 'unavailable', reason: 'user_workdir' } as const;
    const { container } = render(
      <>
        <TurnFilesStat files={files} />
        <TurnFilesList files={files} projectDir="/r" />
      </>,
    );
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByTestId('turn-files-stat')).not.toBeInTheDocument();
    expect(screen.queryByText(/改动未知/)).not.toBeInTheDocument();
  });

  it('sums lines in the stat and lists every file with a link to the diff', async () => {
    const onOpenDiff = vi.fn();
    const files: TurnFiles = {
      status: 'observed',
      items: [
        { path: 'src/a.ts', additions: 2, deletions: 1 },
        { path: 'b.md', additions: 3, deletions: 0, untracked: true },
      ],
    };
    render(
      <>
        <TurnFilesStat files={files} />
        <TurnFilesList files={files} projectDir="/r" onOpenDiff={onOpenDiff} />
      </>,
    );
    expect(screen.getByTestId('turn-files-stat')).toHaveTextContent('改 2 文件+5−1');
    expect(screen.getByTestId('turn-change-summary-files')).toHaveTextContent('src/a.ts');
    await userEvent.click(screen.getByTestId('turn-change-summary-open-diff'));
    expect(onOpenDiff).toHaveBeenCalledOnce();
  });

  it('shows nothing when the turn changed no files', () => {
    const { container } = render(<TurnFilesStat files={{ status: 'observed', items: [] }} />);
    expect(container).toBeEmptyDOMElement();
  });
});
