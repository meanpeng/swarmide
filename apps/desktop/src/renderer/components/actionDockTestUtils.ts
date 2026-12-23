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

/** The dock shows one item at a time: page forward from the first until `find` returns an element on screen. */
export async function pageDockTo<T extends HTMLElement>(find: (dock: HTMLElement) => T | null): Promise<T> {
  const dock = await expandActionDock();
  const press = (name: string) => {
    const btn = within(dock).queryByRole('button', { name });
    if (!btn || (btn as HTMLButtonElement).disabled) return false;
    fireEvent.click(btn);
    return true;
  };
  while (press('上一项'));
  const onScreen = () => {
    const el = find(dock);
    return el && !el.closest('[hidden]') ? el : null;
  };
  let hit = onScreen();
  while (!hit && press('下一项')) hit = onScreen();
  if (!hit) throw new Error('No dock page matches');
  return hit;
}
