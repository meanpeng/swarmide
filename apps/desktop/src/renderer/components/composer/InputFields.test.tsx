import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi, it, expect, afterEach } from 'vitest';
import { parseGatePayload, type AskUserGatePayload, type TaskId, type SeatId, type QueuedMessageId } from '@swarmide/shared';
import { QueueBar } from '../timeline/QueueBar';
import { AskUserWizard } from '../cards/AskUserPanel';
import { SeatDrawer } from '../SeatDrawer';
import { createKernelTestHarness, seedStandardWorkspace } from '../../test/kernelTestHarness';
import { renderWithSwarm, OpenDrawerHelper } from '../../test/componentTestHelpers';
import { Composer } from '../Composer';

afterEach(() => vi.unstubAllGlobals());
function ime(input: HTMLElement) {
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
  fireEvent.keyDown(input, { key: 'Escape', keyCode: 229 });
}
it('edits multiline queue text, ignoring IME Enter and Escape', async () => {
  const user = userEvent.setup();
  const edit = vi.fn();
  render(
    <QueueBar
      items={[
        {
          id: 'a' as QueuedMessageId,
          taskId: 'task' as TaskId,
          seatId: 's' as SeatId,
          route: { mode: 'lead', mentions: [] },
          clientMessageId: 'm',
          text: 'a\nb',
          mentions: [],
          focusSeatId: null,
          attachments: [],
          reason: 'requested',
          rejections: [],
          sendNowAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ]}
      onEdit={edit}
      onDelete={vi.fn()}
      onSendNow={vi.fn()}
    />,
  );
  await user.click(screen.getByTestId('queue-edit-btn-a'));
  const input = screen.getByTestId('queue-edit-input-a');
  ime(input);
  expect(edit).not.toHaveBeenCalled();
  expect(input).toHaveFocus();
  await user.keyboard('{Control>}{End}{/Control}{Shift>}{Enter}{/Shift}c{Enter}');
  expect(edit).toHaveBeenCalledWith(expect.anything(), 'a\nb\nc', []);
});
it('ignores IME keys in member rename including drawer Escape', async () => {
  const h = createKernelTestHarness();
  await seedStandardWorkspace(h, { withoutPendingItems: true });
  const user = userEvent.setup();
  renderWithSwarm(
    h.client,
    <>
      <OpenDrawerHelper handle="后端大师" />
      <SeatDrawer />
    </>,
  );
  const open = await screen.findByTestId('open-drawer-helper');
  await waitFor(() => expect(open).toBeEnabled());
  await user.click(open);
  await user.click(await screen.findByTestId('seat-rename-btn'));
  const input = screen.getByTestId('seat-rename-input');
  fireEvent.change(input, { target: { value: '新昵称' } });
  ime(input);
  await waitFor(() => expect(input).toBeEnabled());
  expect(screen.getByTestId('seat-rename-input')).toHaveValue('新昵称');
});
it('keeps multiline custom answers and inserts paths at the selection before advancing', async () => {
  const user = userEvent.setup();
  const payload = parseGatePayload({
    type: 'ask_user',
    status: 'pending',
    askerHandle: '主控',
    questions: [
      { question: '一', options: [] },
      { question: '二', options: [] },
    ],
  }) as AskUserGatePayload;
  render(<AskUserWizard payload={payload} onSubmit={vi.fn()} onCancel={vi.fn()} />);
  const input = screen.getByTestId('ask-user-custom-input');
  await user.type(input, 'a{Shift>}{Enter}{/Shift}b');
  fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
  expect(input).toHaveValue('a\nb');
  vi.stubGlobal('swarmDesktop', { getPathForFile: (file: File) => '/tmp/' + file.name });
  fireEvent.paste(input, { clipboardData: { files: [new File(['x'], 'a.pdf')] } });
  fireEvent.drop(input, { dataTransfer: { files: [new File(['x'], 'b.txt')] } });
  expect(input).toHaveValue('a\nb/tmp/a.pdf/tmp/b.txt');
  await user.keyboard('{Enter}');
  expect(screen.getByTestId('ask-user-progress')).toHaveTextContent('2/2');
});
it('does not take focus from an active text field', async () => {
  const h = createKernelTestHarness();
  await seedStandardWorkspace(h, { withoutPendingItems: true });
  renderWithSwarm(
    h.client,
    <>
      <input autoFocus aria-label="改名" />
      <Composer />
    </>,
  );
  await screen.findByTestId('composer-target');
  expect(screen.getByLabelText('改名')).toHaveFocus();
});
it('ignores drops while submitting a custom answer', async () => {
  const payload = parseGatePayload({
    type: 'ask_user',
    status: 'pending',
    askerHandle: '主控',
    questions: [{ question: '一', options: [] }],
  }) as AskUserGatePayload;
  render(<AskUserWizard payload={payload} onSubmit={() => new Promise(() => {})} onCancel={vi.fn()} />);
  const input = screen.getByTestId('ask-user-custom-input');
  fireEvent.change(input, { target: { value: '答复' } });
  fireEvent.click(screen.getByTestId('ask-user-submit-btn'));
  expect(input).toBeDisabled();
  vi.stubGlobal('swarmDesktop', { getPathForFile: () => '/tmp/a' });
  fireEvent.drop(input, { dataTransfer: { files: [new File(['x'], 'a')] } });
  expect(input).toHaveValue('答复');
});
