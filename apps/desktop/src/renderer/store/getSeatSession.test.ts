import React from 'react';
import { describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { BoardEvent, BoardSeq, EngineSession, Seat, SeatId, SeatSessionHint, TaskId, TaskSnapshot } from '@swarmide/shared';
import { createKernelTestHarness, seedStandardWorkspace, wrapKernelClient } from '../test/kernelTestHarness';
import { SwarmProvider, useSwarm } from './SwarmContext';
import { SwarmStore } from './SwarmStore';
import { applyBoardEventToSnapshot, applySessionToSnapshot, getSeatSession } from './taskState';

const session = (id: string, createdAt: number, nativeId: string | null, usedTokens: number | null, seatId = 'lead'): EngineSession => ({
  id, taskId: 't', seatId, backend: 'antigravity', nativeId,
  model: { backend: 'antigravity', modelId: 'm', effort: null }, cwd: '/p',
  state: nativeId ? 'closed' : 'crashed', successionReason: null, previousSessionId: null,
  context: usedTokens === null ? null : { usedTokens, windowTokens: 1_000_000, fraction: usedTokens / 1_000_000, usedProvenance: 'reported', windowProvenance: 'reported', updatedAt: createdAt },
  rate: null, pid: null, createdAt, closedAt: createdAt + 1,
}) as unknown as EngineSession;

const resetEvent = (seatId: string, createdAt: number, previousSessionId: string | null = null, seq = 1): BoardEvent => ({
  taskId: 't', seq: seq as BoardSeq, kind: 'system', from: { kind: 'kernel' }, to: [], body: '已重置上下文',
  refs: [], fromSnapshot: null, turnId: null, createdAt,
  payload: { type: 'context_reset', seatId, requestedBy: 'user', previousSessionId },
}) as unknown as BoardEvent;

describe('getSeatSession', () => {
  it('resolves live session, authoritative seatSessionHints, and live context_reset/session updates', () => {
    const leadId = 'lead' as SeatId;
    const seat = (currentSessionId: string | null) => ({ id: leadId, currentSessionId }) as unknown as Seat;
    const s1 = session('s1', 100, 'n-1', 550_000), s2 = session('s2', 200, 'n-2', 42_000);
    const snapWithHints = (sessions: EngineSession[], hint: SeatSessionHint) => ({
      task: { id: 't' as TaskId }, seats: [seat(null)], sessions, headSeq: 1 as BoardSeq,
      seatSessionHints: { [leadId]: hint },
    }) as unknown as TaskSnapshot;

    // Authoritative hint overrides historical scan without needing boardEvents
    const withResumable = snapWithHints([s1], {
      resumableSession: { sessionId: s1.id, nativeId: s1.nativeId, backend: s1.backend, model: s1.model, state: s1.state, createdAt: s1.createdAt },
      lastContextResetSeq: null, lastContextResetAt: null,
    });
    expect(getSeatSession(withResumable, seat(null))?.id).toBe('s1');
    expect(getSeatSession(snapWithHints([s1], { resumableSession: null, lastContextResetSeq: 10 as BoardSeq, lastContextResetAt: 150 }), seat(null))).toBeNull();
    // Active currentSessionId always wins
    expect(getSeatSession(snapWithHints([s1, s2], { resumableSession: null, lastContextResetSeq: 10 as BoardSeq, lastContextResetAt: 150 }), seat('s2'))?.id).toBe('s2');

    // Live context_reset invalidates in-memory seatSessionHints
    const afterReset = applyBoardEventToSnapshot(withResumable, resetEvent('lead', 150, 's1', 20));
    expect(afterReset.seatSessionHints?.[leadId]).toEqual({ resumableSession: null, lastContextResetSeq: 20, lastContextResetAt: 150 });
    expect(getSeatSession(afterReset, seat(null))).toBeNull();

    // Closed historical session predating reset must not resurrect resumableSession; newer session does
    const afterStaleClose = applySessionToSnapshot(afterReset, { ...s1, state: 'closed' });
    expect(getSeatSession(afterStaleClose, seat(null))).toBeNull();
    // Brand-new crashed session without nativeId after reset still surfaces as candidate when no native session exists
    const crashedAfterReset = session('s-crash-post', 160, null, null);
    const afterPostResetCrash = applySessionToSnapshot(afterStaleClose, crashedAfterReset);
    expect(getSeatSession(afterPostResetCrash, seat(null))?.id).toBe('s-crash-post');
    const afterNewSession = applySessionToSnapshot(afterPostResetCrash, { ...s2, state: 'ready' });
    expect(getSeatSession(afterNewSession, seat(null))?.id).toBe('s2');

    // Legacy snapshot without seatSessionHints keeps in-memory fallback and truncates pre-reset sessions first
    const legacySnap = (...sessions: EngineSession[]) => ({ sessions }) as unknown as TaskSnapshot;
    expect(getSeatSession(legacySnap(session('old', 1, 'n-old', 174_000), session('latest-native', 5, 'n-latest', 239_000), session('stuck', 9, null, null)), seat(null), [])?.id).toBe('latest-native');
    expect(getSeatSession(legacySnap(s1), seat(null), [resetEvent('lead', 90, 's1')])).toBeNull();
    expect(getSeatSession(legacySnap(s1, s2), seat(null), [resetEvent('lead', 150, 's1')])?.id).toBe('s2');
    expect(getSeatSession(legacySnap(s1, crashedAfterReset), seat(null), [resetEvent('lead', 150, 's1')])?.id).toBe('s-crash-post');
  });

  it('uses authoritative seatSessionHints across 200+ subsequent board events with zero board/page backfill scans', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    const snapBefore = await h.client.call('task/get', { taskId: seed.taskUiId });
    const leadSeat = snapBefore.seats.find((s) => s.role === 'lead')!;
    const memberSeat = snapBefore.seats.find((s) => s.role === 'member')!;

    await h.client.call('session/reset', { taskId: seed.taskUiId, seatId: leadSeat.id });
    const baseTs = Date.now() + 1000;
    for (let i = 0; i < 210; i++) {
      h.store.board.appendEvent({ taskId: seed.taskUiId, kind: 'agent_message', from: { kind: 'seat', seatId: memberSeat.id }, body: `后续进度消息 #${i + 1}`, createdAt: baseTs + i });
    }

    const { client, calls } = wrapKernelClient(h.client);

    function Probe({ taskA, taskB, seatId }: { taskA: TaskId; taskB: TaskId; seatId: SeatId }) {
      const { activeTaskId, snapshot, boardEvents, selectTask } = useSwarm();
      const resolved = getSeatSession(snapshot, snapshot?.seats.find((s) => s.id === seatId) ?? null);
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
    render(React.createElement(SwarmProvider, { injectedClient: client, children: React.createElement(Probe, { taskA: seed.taskUiId, taskB: seed.taskSoloId, seatId: leadSeat.id }) }));

    await waitFor(() => expect(screen.getByTestId('active-task')).toHaveTextContent(seed.taskUiId));
    await waitFor(() => expect(screen.getByTestId('session-id')).toHaveTextContent('NONE'));
    expect(Number(screen.getByTestId('board-len').textContent)).toBeLessThanOrEqual(200);

    await user.click(screen.getByTestId('switch-b'));
    await waitFor(() => expect(screen.getByTestId('active-task')).toHaveTextContent(seed.taskSoloId));
    await user.click(screen.getByTestId('switch-a'));
    await waitFor(() => expect(screen.getByTestId('active-task')).toHaveTextContent(seed.taskUiId));
    await waitFor(() => expect(screen.getByTestId('session-id')).toHaveTextContent('NONE'));

    // Zero historical board/page backfill calls (beforeSeq is only for explicit jumpToSeq, never reset lookup).
    const backfillPages = calls.filter(
      (c) => c.method === 'board/page' && (c.params as { beforeSeq?: number }).beforeSeq !== undefined,
    );
    expect(backfillPages).toHaveLength(0);
  });

  it('keeps live getSeatSession aligned with kernel task/get when the very first session open fails with crashed/nativeId=null, while preserving reset interception', async () => {
    const h = createKernelTestHarness();
    const created = await h.client.call('task/create', {
      title: '首回合认证失败任务',
      projectDir: null,
      lead: { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' },
      permission: 'auto_edit',
    });
    const taskId = created.task.id;
    const leadId = created.task.leadSeatId;

    const { client, emit } = wrapKernelClient(h.client);
    const store = new SwarmStore({ injectedClient: client, batchMode: 'sync' });
    store.start();
    try {
      await waitFor(() => expect(store.getState().snapshot?.task.id).toBe(taskId));
      await waitFor(() => expect(store.getState().loading).toBe(false));
      const initialSnap = store.getState().snapshot!;
      expect(getSeatSession(initialSnap, initialSnap.seats.find((s) => s.id === leadId)!)).toBeNull();

      // Reject the very first adapter open (auth failure) -> real Coordinator inserts crashed/nativeId=null session.
      h.claude.open = async () => { throw new Error('authentication failed: invalid token'); };
      await h.client.call('composer/send', {
        taskId,
        clientMessageId: 'first-auth-fail',
        text: '你好，请开始',
        mentions: [],
        focusSeatId: null,
        attachments: [],
      });

      await waitFor(() => {
        const sess = store.getState().snapshot?.sessions.find((s) => s.seatId === leadId && s.state === 'crashed');
        expect(sess).toBeDefined();
      });

      const liveSnap = store.getState().snapshot!;
      const liveLead = liveSnap.seats.find((s) => s.id === leadId)!;
      const liveResolved = getSeatSession(liveSnap, liveLead);
      const kernelSnap = await h.client.call('task/get', { taskId });
      const kernelHint = kernelSnap.seatSessionHints?.[leadId]?.resumableSession ?? null;

      expect(kernelHint).not.toBeNull();
      expect(liveResolved).not.toBeNull();
      expect(liveResolved!.id).toBe(kernelHint!.sessionId);
      expect(liveResolved!.state).toBe('crashed');
      expect(liveResolved!.nativeId).toBeNull();
      expect(liveSnap.seatSessionHints?.[leadId]?.resumableSession?.sessionId).toBe(kernelHint!.sessionId);

      // Resetting the seat invalidates the crashed session live, and a late session/updated for it must not resurrect it.
      await h.client.call('session/reset', { taskId, seatId: leadId });
      await waitFor(() => {
        const s = store.getState().snapshot!;
        expect(getSeatSession(s, s.seats.find((seat) => seat.id === leadId)!)).toBeNull();
      });
      emit('session/updated', { session: { ...liveResolved!, state: 'crashed' } });
      const afterResetSnap = store.getState().snapshot!;
      expect(getSeatSession(afterResetSnap, afterResetSnap.seats.find((seat) => seat.id === leadId)!)).toBeNull();
      const kernelAfterReset = await h.client.call('task/get', { taskId });
      expect(kernelAfterReset.seatSessionHints?.[leadId]?.resumableSession).toBeNull();
    } finally {
      store.dispose();
    }
  });

  it('keeps live getSeatSession aligned with kernel task/get when a turn succeeds, context resets, and the next session open fails (crashed/nativeId=null)', async () => {
    const h = createKernelTestHarness();
    const created = await h.client.call('task/create', {
      title: '重置后新会话失败一致性回归',
      projectDir: null,
      lead: { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' },
      permission: 'auto_edit',
    });
    const taskId = created.task.id;
    const leadId = created.task.leadSeatId;

    const { client } = wrapKernelClient(h.client);
    const store = new SwarmStore({ injectedClient: client, batchMode: 'sync' });
    store.start();
    try {
      await waitFor(() => expect(store.getState().snapshot?.task.id).toBe(taskId));
      await waitFor(() => expect(store.getState().loading).toBe(false));

      // 1) First turn starts and finishes cleanly -> S1 has nativeId and state='ready'
      await h.client.call('composer/send', {
        taskId,
        clientMessageId: 'ok-turn-1',
        text: '第一轮正常完成',
        mentions: [],
        focusSeatId: null,
        attachments: [],
      });
      await waitFor(() => expect(h.claude.sent).toHaveLength(1));
      h.claude.text(h.claude.sent[0]!.handle, '已完成第一轮');
      h.claude.finish(h.claude.sent[0]!.handle, 'end_turn');
      await waitFor(() => {
        const s = store.getState().snapshot!;
        const lead = s.seats.find((seat) => seat.id === leadId)!;
        const sess = getSeatSession(s, lead);
        expect(sess?.nativeId).toBeTruthy();
        expect(lead.runtime).toBe('idle');
      });
      const firstSessionId = getSeatSession(store.getState().snapshot!, store.getState().snapshot!.seats.find((s) => s.id === leadId)!)!.id;

      // 2) Reset context -> S1 is closed & invalidated by context_reset
      await h.client.call('session/reset', { taskId, seatId: leadId });
      await waitFor(() => {
        const s = store.getState().snapshot!;
        expect(getSeatSession(s, s.seats.find((seat) => seat.id === leadId)!)).toBeNull();
      });

      // Ensure post-reset session timestamp is strictly after reset createdAt
      await new Promise((r) => setTimeout(r, 5));

      // 3) Next turn fails during adapter.open -> S2 inserted as crashed with nativeId=null
      h.claude.open = async () => { throw new Error('authentication failed after reset'); };
      await h.client.call('composer/send', {
        taskId,
        clientMessageId: 'post-reset-fail-2',
        text: '重置后重启会话',
        mentions: [],
        focusSeatId: null,
        attachments: [],
      });
      await waitFor(() => {
        const s2 = store.getState().snapshot?.sessions.find((s) => s.seatId === leadId && s.id !== firstSessionId && s.state === 'crashed');
        expect(s2).toBeDefined();
      });

      const liveSnap = store.getState().snapshot!;
      const liveLead = liveSnap.seats.find((s) => s.id === leadId)!;
      const liveResolved = getSeatSession(liveSnap, liveLead);
      const kernelSnap = await h.client.call('task/get', { taskId });
      const kernelHint = kernelSnap.seatSessionHints?.[leadId]?.resumableSession ?? null;

      expect(kernelHint).not.toBeNull();
      expect(liveResolved).not.toBeNull();
      expect(liveResolved!.id).not.toBe(firstSessionId);
      expect(liveResolved!.id).toBe(kernelHint!.sessionId);
      expect(liveResolved!.state).toBe('crashed');
      expect(liveResolved!.nativeId).toBeNull();
      expect(liveSnap.seatSessionHints?.[leadId]?.resumableSession?.sessionId).toBe(kernelHint!.sessionId);

      // 4) Retrying after the post-reset open failure must STILL pass resumeNativeId=null (never resurrect pre-reset S1!)
      const firstNativeId = liveSnap.sessions.find((s) => s.id === firstSessionId)!.nativeId;
      const openOptsLog: Array<{ resumeNativeId: string | null }> = [];
      const origOpen = Object.getPrototypeOf(h.claude).open as typeof h.claude.open;
      h.claude.open = async (opts) => {
        openOptsLog.push({ resumeNativeId: opts.resumeNativeId });
        return origOpen.call(h.claude, opts);
      };
      await h.client.call('seat/retry', { taskId, seatId: leadId });
      await waitFor(() => expect(h.claude.sent).toHaveLength(2));
      h.claude.text(h.claude.sent[1]!.handle, '重置后重试成功');
      h.claude.finish(h.claude.sent[1]!.handle, 'end_turn');
      await waitFor(() => {
        const s = store.getState().snapshot!;
        const lead = s.seats.find((seat) => seat.id === leadId)!;
        expect(lead.runtime).toBe('idle');
        expect(getSeatSession(s, lead)?.nativeId).toBeTruthy();
      });

      expect(openOptsLog).toEqual([{ resumeNativeId: null }]);
      expect(h.claude.sent[1]!.input.text).not.toContain('摘要接力包');
      const retriedSnap = store.getState().snapshot!;
      const retriedSession = getSeatSession(retriedSnap, retriedSnap.seats.find((s) => s.id === leadId)!)!;
      expect(retriedSession.nativeId).not.toBe(firstNativeId);
      const kernelAfterRetry = await h.client.call('task/get', { taskId });
      expect(kernelAfterRetry.seatSessionHints?.[leadId]?.resumableSession?.sessionId).toBe(retriedSession.id);
    } finally {
      store.dispose();
    }
  });
});
