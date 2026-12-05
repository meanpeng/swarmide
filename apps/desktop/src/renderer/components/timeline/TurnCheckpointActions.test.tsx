import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { BoardEvent, TurnCheckpointMarker } from '@swarmide/shared';
import { TurnCheckpointActions } from './TurnCheckpointActions';

const mocks = vi.hoisted(() => ({ call: vi.fn(), selectTask: vi.fn(), pushNotice: vi.fn() }));
vi.mock('../../store/SwarmContext', () => ({
  useSwarmSelector: (select: (s: unknown) => unknown) => select({ client: { call: mocks.call } }),
  useSwarmActions: () => mocks,
}));

const event = { taskId: 'task-a', seq: 42 } as BoardEvent;
const checkpoint = { key: 'kt_test', before: true, after: true } as TurnCheckpointMarker;

beforeEach(() => vi.resetAllMocks());

describe('TurnCheckpointActions', () => {
  it('requires a confirmation and sends the selected rollback mode', async () => {
    render(<TurnCheckpointActions event={event} checkpoint={checkpoint} />);
    await userEvent.click(screen.getByRole('button', { name: '回退' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('回退到本回合开始前');
    expect(mocks.call).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(mocks.call).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('button', { name: '回退' }));
    await userEvent.click(screen.getByRole('button', { name: '回退并保留改动' }));
    expect(mocks.call).toHaveBeenLastCalledWith('checkpoint/rollback', {
      taskId: 'task-a', turnSeq: 42, mode: 'keep_changes', confirmed: true,
    });

    await userEvent.click(screen.getByRole('button', { name: '回退' }));
    await userEvent.click(screen.getByRole('button', { name: '回退并还原文件' }));
    expect(mocks.call).toHaveBeenLastCalledWith('checkpoint/rollback', {
      taskId: 'task-a', turnSeq: 42, mode: 'restore_files', confirmed: true,
    });
  });

  it('opens the new task after forking from the selected phase', async () => {
    mocks.call.mockResolvedValue({ task: { id: 'fork-task' } });
    render(<TurnCheckpointActions event={event} checkpoint={checkpoint} />);
    await userEvent.click(screen.getByRole('button', { name: '分叉' }));
    await userEvent.click(screen.getByRole('button', { name: '从结束后分叉' }));
    expect(mocks.call).toHaveBeenCalledWith('checkpoint/fork', { taskId: 'task-a', turnSeq: 42, phase: 'after' });
    await waitFor(() => expect(mocks.selectTask).toHaveBeenCalledWith('fork-task'));
  });
});
