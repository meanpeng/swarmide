import React from 'react';
import { act, render, waitFor } from '@testing-library/react';
import type { EngineSessionId, MentionCandidate, SeatId, TaskId, TurnId } from '@swarmide/shared';
import { describe, expect, it, vi } from 'vitest';
import { createKernelTestHarness, seedStandardWorkspace, withRpcOverrides, wrapKernelClient } from '../test/kernelTestHarness';
import {
  SwarmProvider,
  SwarmStore,
  useActiveLiveStreams,
  useExperienceSlice,
  useSeatLiveStream,
  useSwarm,
  useSwarmActions,
  useSwarmSelector,
} from './SwarmContext';

const turnStart = (turnId = 'turn-perf') => ({
  type: 'turn_started' as const,
  sessionId: 'ses-perf' as EngineSessionId,
  backend: 'claude-code' as const,
  turnId: turnId as TurnId,
  at: 1000,
});

const textDelta = (text: string, at: number, turnId = 'turn-perf') => ({
  type: 'text_delta' as const,
  sessionId: 'ses-perf' as EngineSessionId,
  backend: 'claude-code' as const,
  turnId: turnId as TurnId,
  messageId: null,
  text,
  at,
});

describe('SwarmStore fine-grained subscription, coalescing & review regressions', () => {
  it('100 deltas: 0 re-renders on non-streaming slices, rAF coalesces 100 -> 1 notification vs 100 in sync mode', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    const snap = await h.client.call('task/get', { taskId: seed.taskUiId });
    const leadSeatId = snap.seats.find((s) => s.role === 'lead')!.id as SeatId;
    const memberSeatId = snap.seats.find((s) => s.role === 'member')!.id as SeatId;

    // 1. Direct store notification comparison: sync (100 notifications) vs rAF (0 before frame, 1 on frame)
    const wrappedSync = wrapKernelClient(h.client);
    const syncStore = new SwarmStore({ injectedClient: wrappedSync.client, batchMode: 'sync' });
    syncStore.start();
    await waitFor(() => expect(syncStore.getState().activeTaskId).toBe(seed.taskUiId));
    wrappedSync.emit('engine/event', { taskId: seed.taskUiId, seatId: leadSeatId, event: turnStart() });
    let syncNotifications = 0;
    const unsubSync = syncStore.subscribe(() => { syncNotifications++; });
    for (let i = 0; i < 100; i++) {
      wrappedSync.emit('engine/event', { taskId: seed.taskUiId, seatId: leadSeatId, event: textDelta(`s${i} `, 1001 + i) });
    }
    unsubSync();
    syncStore.dispose();
    expect(syncNotifications).toBe(100);

    // 2. React component render count in rAF mode
    const { client, emit } = wrapKernelClient(h.client);
    let rafCallbacks: FrameRequestCallback[] = [];
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    globalThis.cancelAnimationFrame = vi.fn(() => { rafCallbacks = []; });
    const flushRaf = () => {
      const pending = rafCallbacks;
      rafCallbacks = [];
      for (const cb of pending) cb(performance.now());
    };

    const counts = { actions: 0, tasks: 0, draftConfig: 0, experience: 0, otherSeat: 0, targetSeat: 0, activeStreams: 0, legacy: 0 };
    let latestText = '';
    let activeTaskIdObserved: string | null = null;

    function ActionsOnly() { useSwarmActions(); counts.actions++; return null; }
    function TasksSub() { useSwarmSelector((s) => s.tasks); activeTaskIdObserved = useSwarmSelector((s) => s.activeTaskId); counts.tasks++; return null; }
    function DraftSub() { useSwarmSelector((s) => s.draftConfig); counts.draftConfig++; return null; }
    function ExpSub() { useExperienceSlice(); counts.experience++; return null; }
    function OtherSeatSub() { useSeatLiveStream(memberSeatId); counts.otherSeat++; return null; }
    function TargetSeatSub() { latestText = useSeatLiveStream(leadSeatId)?.text ?? ''; counts.targetSeat++; return null; }
    function ActiveStreamsSub() { useActiveLiveStreams(); counts.activeStreams++; return null; }
    function LegacySub() { useSwarm(); counts.legacy++; return null; }

    const { unmount } = render(
      <SwarmProvider injectedClient={client} batchMode="raf">
        <ActionsOnly /><TasksSub /><DraftSub /><ExpSub />
        <OtherSeatSub /><TargetSeatSub /><ActiveStreamsSub /><LegacySub />
      </SwarmProvider>,
    );

    try {
      await waitFor(() => expect(activeTaskIdObserved).toBe(seed.taskUiId));
      act(() => { emit('engine/event', { taskId: seed.taskUiId, seatId: leadSeatId, event: turnStart() }); });
      const before = { ...counts };

      // Emit 100 deltas before rAF fires -> 0 renders before frame!
      act(() => {
        for (let i = 0; i < 100; i++) {
          emit('engine/event', { taskId: seed.taskUiId, seatId: leadSeatId, event: textDelta(`t${i} `, 1001 + i) });
        }
      });
      expect(counts.targetSeat - before.targetSeat).toBe(0);
      expect(rafCallbacks.length).toBe(1);

      // Flush rAF -> coalesced into 1 render on stream subscribers, 0 on non-streaming slices
      act(() => { flushRaf(); });
      expect(counts.actions - before.actions).toBe(0);
      expect(counts.tasks - before.tasks).toBe(0);
      expect(counts.draftConfig - before.draftConfig).toBe(0);
      expect(counts.experience - before.experience).toBe(0);
      expect(counts.otherSeat - before.otherSeat).toBe(0);
      expect(counts.targetSeat - before.targetSeat).toBe(1);
      expect(counts.activeStreams - before.activeStreams).toBe(1);
      expect(counts.legacy - before.legacy).toBe(1);
      expect(latestText.trim().split(' ')).toHaveLength(100);
    } finally {
      unmount();
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancelRaf;
      await h.dispose();
    }
  });

  it('recomputes useSeatLiveStream immediately when seatId prop switches A -> B on the same component instance', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    const snap = await h.client.call('task/get', { taskId: seed.taskUiId });
    const seatA = snap.seats.find((s) => s.role === 'lead')!.id as SeatId;
    const seatB = snap.seats.find((s) => s.role === 'member')!.id as SeatId;
    const { client, emit } = wrapKernelClient(h.client);

    let observed = '';
    let activeId: string | null = null;
    function SeatProbe({ seatId }: { seatId: SeatId }) {
      activeId = useSwarmSelector((s) => s.activeTaskId);
      observed = useSeatLiveStream(seatId)?.text ?? '';
      return null;
    }

    const { rerender, unmount } = render(
      <SwarmProvider injectedClient={client}>
        <SeatProbe seatId={seatA} />
      </SwarmProvider>,
    );
    try {
      await waitFor(() => expect(activeId).toBe(seed.taskUiId));
      act(() => {
        emit('engine/event', { taskId: seed.taskUiId, seatId: seatA, event: textDelta('alpha', 1001) });
        emit('engine/event', { taskId: seed.taskUiId, seatId: seatB, event: textDelta('beta', 1002) });
      });
      expect(observed).toBe('alpha');

      rerender(
        <SwarmProvider injectedClient={client}>
          <SeatProbe seatId={seatB} />
        </SwarmProvider>,
      );
      expect(observed).toBe('beta');
    } finally {
      unmount();
      await h.dispose();
    }
  });

  it('rAF mode publishes buffered text_delta when followed by a no-op raw event in the same frame', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    const snap = await h.client.call('task/get', { taskId: seed.taskUiId });
    const seatA = snap.seats.find((s) => s.role === 'lead')!.id as SeatId;
    const { client, emit } = wrapKernelClient(h.client);

    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = vi.fn(() => 1);
    globalThis.cancelAnimationFrame = vi.fn();

    let seatText = '';
    let monolithText = '';
    let activeId: string | null = null;
    function Probe() {
      activeId = useSwarmSelector((s) => s.activeTaskId);
      seatText = useSeatLiveStream(seatA)?.text ?? '';
      monolithText = useSwarm().liveStreams[seatA]?.text ?? '';
      return null;
    }

    const { unmount } = render(
      <SwarmProvider injectedClient={client} batchMode="raf">
        <Probe />
      </SwarmProvider>,
    );
    try {
      await waitFor(() => expect(activeId).toBe(seed.taskUiId));
      act(() => {
        emit('engine/event', { taskId: seed.taskUiId, seatId: seatA, event: textDelta('hello-raf', 2001) });
        emit('engine/event', {
          taskId: seed.taskUiId,
          seatId: seatA,
          event: { type: 'raw', sessionId: 'ses-perf' as EngineSessionId, backend: 'claude-code', turnId: null, at: 2002, native: { ping: true } },
        });
      });
      expect(seatText).toBe('hello-raf');
      expect(monolithText).toBe('hello-raf');
    } finally {
      unmount();
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancelRaf;
      await h.dispose();
    }
  });

  it('refreshes draft mentions on client reconnect and preserves existing candidates when seat/updated refresh fails', async () => {
    const h = createKernelTestHarness();
    const dir = '/tmp/swarm-draft-mentions';
    const candA: MentionCandidate = { taskId: 't1' as TaskId, seatId: 's1' as SeatId, handle: '后端A', backend: 'codex', modelId: 'gpt-6.2-sol', effort: 'high', runtime: 'idle' };
    const candB: MentionCandidate = { taskId: 't2' as TaskId, seatId: 's2' as SeatId, handle: '前端B', backend: 'claude-code', modelId: 'opus', effort: 'high', runtime: 'idle' };

    let calls1 = 0;
    let failRefresh1 = false;
    const c1 = wrapKernelClient(withRpcOverrides(h.client, {
      'task/list': () => [],
      'composer/workspaceMentionCandidates': () => {
        calls1++;
        if (failRefresh1) throw new Error('transient rpc failure');
        return [candA];
      },
    }));

    let calls2 = 0;
    const c2 = wrapKernelClient(withRpcOverrides(h.client, {
      'task/list': () => [],
      'composer/workspaceMentionCandidates': () => {
        calls2++;
        return [candB];
      },
    }));

    let draftMentions: MentionCandidate[] = [];
    let actions!: ReturnType<typeof useSwarmActions>;
    function Probe() {
      draftMentions = useSwarmSelector((s) => s.draftMentionCandidates);
      actions = useSwarmActions();
      return null;
    }

    const { unmount } = render(
      <SwarmProvider injectedClient={c1.client}>
        <Probe />
      </SwarmProvider>,
    );
    try {
      await waitFor(() => expect(actions).toBeDefined());
      act(() => { actions.updateDraftConfig({ projectDir: dir }); });
      await waitFor(() => expect(draftMentions.map((m) => m.handle)).toEqual(['后端A']));
      expect(calls1).toBe(1);

      // Bug 4: seat/updated refresh fails transiently -> existing candidates MUST be preserved
      failRefresh1 = true;
      act(() => {
        c1.emit('seat/updated', {
          seat: {
            id: 's1' as SeatId, taskId: 't1' as TaskId, handle: '后端A', role: 'member', lifecycle: 'active', runtime: 'idle',
            model: { backend: 'codex', modelId: 'gpt-6.2-sol', effort: 'high' }, permission: 'auto_edit',
            currentSessionId: null, worktreePath: null, createdAt: 1, updatedAt: 2,
          } as never,
        });
      });
      await waitFor(() => expect(calls1).toBe(2));
      expect(draftMentions.map((m) => m.handle)).toEqual(['后端A']);

      // Bug 3: same-store disconnect & reconnect on the exact same draftDir -> queries new client and replaces old seats
      const origDesktop = window.swarmDesktop;
      const statusListeners: ((info: { isElectron: boolean; kernelReady: boolean; kernelError: string | null; kernelEntryPath: string | null; appVersion: string; platform: string }) => void)[] = [];
      let frameListeners: ((frame: unknown) => void)[] = [];
      let activeClient = c1.client;
      window.swarmDesktop = {
        getRuntimeInfo: async () => ({ isElectron: true, kernelReady: true, kernelError: null, kernelEntryPath: '/k', appVersion: '0.1.0', platform: 'darwin' }),
        retryKernel: async () => ({ isElectron: true, kernelReady: true, kernelError: null, kernelEntryPath: '/k', appVersion: '0.1.0', platform: 'darwin' }),
        requestKernelPort: async () => ({ ok: true }),
        sendKernelFrame: (frame: { kind: string; id?: number; method?: string; params?: unknown }) => {
          if (frame.kind !== 'req') return;
          void activeClient.call(frame.method as never, frame.params as never).then(
            (result) => { for (const l of frameListeners) l({ kind: 'res', id: frame.id, ok: true, result }); },
            (err) => { for (const l of frameListeners) l({ kind: 'res', id: frame.id, ok: false, error: { code: 'INTERNAL', message: String(err) } }); },
          );
        },
        onKernelFrame: (l: (frame: unknown) => void) => { frameListeners.push(l); return () => { frameListeners = frameListeners.filter((x) => x !== l); }; },
        onKernelStatus: (l: (info: { isElectron: boolean; kernelReady: boolean; kernelError: string | null; kernelEntryPath: string | null; appVersion: string; platform: string }) => void) => {
          statusListeners.push(l);
          return () => { const i = statusListeners.indexOf(l); if (i >= 0) statusListeners.splice(i, 1); };
        },
      } as unknown as Window['swarmDesktop'];

      const liveStore = new SwarmStore();
      liveStore.start();
      try {
        failRefresh1 = false;
        liveStore.actions.updateDraftConfig({ projectDir: dir });
        await waitFor(() => expect(liveStore.getState().draftMentionCandidates.map((m) => m.handle)).toEqual(['后端A']));

        // Disconnect
        for (const l of statusListeners) {
          l({ isElectron: true, kernelReady: false, kernelError: 'lost', kernelEntryPath: '/k', appVersion: '0.1.0', platform: 'darwin' });
        }
        expect(liveStore.getState().draftMentionCandidates).toEqual([]);

        // Reconnect to c2 on the same draftDir -> must query c2 and load 前端B
        activeClient = c2.client;
        await liveStore.actions.retryConnection();
        await waitFor(() => expect(calls2).toBe(1));
        await waitFor(() => expect(liveStore.getState().draftMentionCandidates.map((m) => m.handle)).toEqual(['前端B']));
      } finally {
        liveStore.dispose();
        window.swarmDesktop = origDesktop;
      }
    } finally {
      unmount();
      await h.dispose();
    }
  });
});
