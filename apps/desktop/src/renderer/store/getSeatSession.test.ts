import React from 'react';
import { describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { BoardEvent, EngineSession, Seat, SeatId, TaskId, TaskSnapshot } from '@swarmide/shared';
import { createKernelTestHarness, seedStandardWorkspace } from '../test/kernelTestHarness';
import { SwarmProvider, useSwarm } from './SwarmContext';
import { getSeatSession } from './taskState';

const session = (id: string, createdAt: number, nativeId: string | null, usedTokens: number | null, seatId = 'lead'): EngineSession => ({
  id, taskId: 't', seatId, backend: 'antigravity', nativeId,
  model: { backend: 'antigravity', modelId: 'm', effort: null }, cwd: '/p',
  state: nativeId ? 'closed' : 'crashed', successionReason: null, previousSessionId: null,
  context: usedTokens === null ? null : { usedTokens, windowTokens: 1_000_000, fraction: usedTokens / 1_000_000, usedProvenance: 'reported', windowProvenance: 'reported', updatedAt: createdAt },
  rate: null, pid: null, createdAt, closedAt: createdAt + 1,
}) as unknown as EngineSession;

const resetEvent = (seatId: string, createdAt: number, previousSessionId: string | null = null): BoardEvent => ({
  taskId: 't', seq: 1, kind: 'system', from: { kind: 'kernel' }, to: [], body: '已重置上下文',
  refs: [], fromSnapshot: null, turnId: null, createdAt,
  payload: { type: 'context_reset', seatId, requestedBy: 'user', previousSessionId },
}) as unknown as BoardEvent;

describe('getSeatSession', () => {
  it('resolves live session, newest native historical session, and context_reset invalidation rules', () => {
    const seat = (currentSessionId: string | null) => ({ id: 'lead', currentSessionId }) as unknown as Seat;
    const snap = (...sessions: EngineSession[]) => ({ sessions }) as unknown as TaskSnapshot;
    const s1 = session('s1', 100, 'n-1', 550_000), s2 = session('s2', 200, 'n-2', 42_000), reset150 = [resetEvent('lead', 150, 's1')];

    expect(getSeatSession(snap(session('old', 1, 'n-old', 174_000), session('latest-native', 5, 'n-latest', 239_000), session('stuck', 9, null, null)), seat(null), [])?.id).toBe('latest-native');
    expect(getSeatSession(snap(session('old', 1, 'n-old', 1), session('newer', 2, 'n-new', 2)), seat('old'))?.id).toBe('old');
    expect(getSeatSession(snap(s1), seat(null), [resetEvent('lead', 90, 's1')])).toBeNull();
    expect(getSeatSession(snap(s1), seat(null), [resetEvent('lead', 100, null)])).toBeNull();
    expect(getSeatSession(snap(s1, s2), seat('s2'), reset150)?.id).toBe('s2');
    expect(getSeatSession(snap(s1, s2), seat(null), reset150)?.id).toBe('s2');
    expect(getSeatSession(snap(session('s-lead', 100, 'n-lead', 220_000, 'lead'), session('s-other', 100, 'n-other', 330_000, 'worker-1')), seat(null), [resetEvent('worker-1', 200, 's-other')])?.id).toBe('s-lead');
  });

  it('backfills context_reset across 200+ subsequent board events when switching away and back to a task', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    const snapBefore = await h.client.call('task/get', { taskId: seed.taskUiId });
    const leadSeat = snapBefore.seats.find((s) => s.role === 'lead')!;
    const memberSeat = snapBefore.seats.find((s) => s.role === 'member')!;

    await h.client.call('session/reset', { taskId: seed.taskUiId, seatId: leadSeat.id });
    const baseTs = Date.now() + 1000;
    for (let i = 0; i < 210; i++) {
      h.store.appendEvent({ taskId: seed.taskUiId, kind: 'agent_message', from: { kind: 'seat', seatId: memberSeat.id }, body: `后续进度消息 #${i + 1}`, createdAt: baseTs + i });
    }

    function Probe({ taskA, taskB, seatId }: { taskA: TaskId; taskB: TaskId; seatId: SeatId }) {
      const { activeTaskId, snapshot, boardEvents, contextResetEvents, selectTask } = useSwarm();
      const resolved = getSeatSession(snapshot, snapshot?.seats.find((s) => s.id === seatId) ?? null, contextResetEvents);
      return React.createElement(
        'div', null,
        React.createElement('span', { 'data-testid': 'active-task' }, activeTaskId ?? ''),
        React.createElement('span', { 'data-testid': 'board-len' }, String(boardEvents.length)),
        React.createElement('span', { 'data-testid': 'session-id' }, resolved ? resolved.id : 'NONE'),
        React.createElement('button', { type: 'button', 'data-testid': 'switch-b', onClick: () => void selectTask(taskB) }, 'B'),
        React.createElement('button', { type: 'button', 'data-testid': 'switch-a', onClick: () => void selectTask(taskA) }, 'A'),
      );
    }

    const user = userEvent.setup();
    render(React.createElement(SwarmProvider, { injectedClient: h.client, children: React.createElement(Probe, { taskA: seed.taskUiId, taskB: seed.taskSoloId, seatId: leadSeat.id }) }));

    await waitFor(() => expect(screen.getByTestId('active-task')).toHaveTextContent(seed.taskUiId));
    await waitFor(() => expect(screen.getByTestId('session-id')).toHaveTextContent('NONE'));
    expect(Number(screen.getByTestId('board-len').textContent)).toBeLessThanOrEqual(200);

    await user.click(screen.getByTestId('switch-b'));
    await waitFor(() => expect(screen.getByTestId('active-task')).toHaveTextContent(seed.taskSoloId));
    await user.click(screen.getByTestId('switch-a'));
    await waitFor(() => expect(screen.getByTestId('active-task')).toHaveTextContent(seed.taskUiId));
    await waitFor(() => expect(screen.getByTestId('session-id')).toHaveTextContent('NONE'));
  });
});
