import { expect } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';

/** The 待你处理 dock is a thin bar by default; open it (no-op when this task is already remembered as expanded). */
export async function expandActionDock(): Promise<HTMLElement> {
  const dock = await screen.findByTestId('composer-action-dock');
  const toggle = within(dock).queryByRole('button', { name: /^展开/ });
  if (toggle) fireEvent.click(toggle);
  await waitFor(() => expect(within(dock).getByTestId('action-dock-body')).toBeInTheDocument());
  return dock;
}
