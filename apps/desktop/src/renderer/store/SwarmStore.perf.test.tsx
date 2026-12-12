import { textTurnDelta } from '../test/componentTestHelpers';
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

function mockRaf() {
  let cbs: FrameRequestCallback[] = [];
  const origRaf = globalThis.requestAnimationFrame,
    origCancel = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => (cbs.push(cb), cbs.length));
  globalThis.cancelAnimationFrame = vi.fn(() => {
    cbs = [];
  });
  return {
    get count() {
      return cbs.length;
    },
    flush: () => {
      const pending = cbs;
      cbs = [];
      for (const cb of pending) cb(performance.now());
    },
    restore: () => {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancel;
    },
  };
}

async function setupPerfEnv() {
  const h = createKernelTestHarness();
  const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
  const snap = await h.client.call('task/get', { taskId: seed.taskUiId });
  const leadSeatId = snap.seats.find((s) => s.role === 'lead')!.id as SeatId;
  const memberSeatId = snap.seats.find((s) => s.role === 'member')!.id as SeatId;
  return { h, taskId: seed.taskUiId, leadSeatId, memberSeatId, ...wrapKernelClient(h.client) };
}

describe('SwarmStore fine-grained subscription, coalescing & review regressions', () => {
  it('100 deltas: 0 re-renders on non-streaming slices, rAF coalesces 100 -> 1 notification vs 100 in sync mode', async () => {
    const { h, taskId, leadSeatId, memberSeatId, client, emit } = await setupPerfEnv();

    const wrappedSync = wrapKernelClient(h.client);
    const syncStore = new SwarmStore({ injectedClient: wrappedSync.client, batchMode: 'sync' });
    syncStore.start();
    await waitFor(() => expect(syncStore.getState().activeTaskId).toBe(taskId));
    wrappedSync.emit('engine/event', { taskId, seatId: leadSeatId, event: turnStart() });
    let syncNotifications = 0;
    const unsubSync = syncStore.subscribe(() => {
      syncNotifications++;
    });
    for (let i = 0; i < 100; i++)
      wrappedSync.emit('turn/item', textTurnDelta(taskId, leadSeatId, `s${i} `, 1001 + i, 'turn-perf' as TurnId));
    unsubSync();
    syncStore.dispose();
    expect(syncNotifications).toBe(100);

    const raf = mockRaf();
    const counts = { actions: 0, tasks: 0, draftConfig: 0, experience: 0, otherSeat: 0, targetSeat: 0, activeStreams: 0, legacy: 0 };
    let latestText = '',
      activeTaskIdObserved: string | null = null;

    function ActionsOnly() {
      useSwarmActions();
      counts.actions++;
      return null;
    }
    function TasksSub() {
      useSwarmSelector((s) => s.tasks);
      activeTaskIdObserved = useSwarmSelector((s) => s.activeTaskId);
      counts.tasks++;
      return null;
    }
    function DraftSub() {
      useSwarmSelector((s) => s.draftConfig);
      counts.draftConfig++;
      return null;
    }
    function ExpSub() {
      useExperienceSlice();
      counts.experience++;
      return null;
    }
    function OtherSeatSub() {
      useSeatLiveStream(memberSeatId);
      counts.otherSeat++;
      return null;
    }
    function TargetSeatSub() {
      latestText = useSeatLiveStream(leadSeatId)?.text ?? '';
      counts.targetSeat++;
      return null;
    }
    function ActiveStreamsSub() {
      useActiveLiveStreams();
      counts.activeStreams++;
      return null;
    }
    function LegacySub() {
      useSwarm();
      counts.legacy++;
      return null;
    }

    const { unmount } = render(
      <SwarmProvider injectedClient={client} batchMode="raf">
        <ActionsOnly />
        <TasksSub />
        <DraftSub />
        <ExpSub />
        <OtherSeatSub />
        <TargetSeatSub />
        <ActiveStreamsSub />
        <LegacySub />
      </SwarmProvider>,
    );
    try {
      await waitFor(() => expect(activeTaskIdObserved).toBe(taskId));
      act(() => {
        emit('engine/event', { taskId, seatId: leadSeatId, event: turnStart() });
      });
      const before = { ...counts };

      act(() => {
        for (let i = 0; i < 100; i++) emit('turn/item', textTurnDelta(taskId, leadSeatId, `t${i} `, 1001 + i, 'turn-perf' as TurnId));
      });
      expect(counts.targetSeat - before.targetSeat).toBe(0);
      expect(raf.count).toBe(1);

      act(() => {
        raf.flush();
      });
      expect({
        actions: counts.actions - before.actions,
        tasks: counts.tasks - before.tasks,
        draftConfig: counts.draftConfig - before.draftConfig,
        experience: counts.experience - before.experience,
        otherSeat: counts.otherSeat - before.otherSeat,
        targetSeat: counts.targetSeat - before.targetSeat,
        activeStreams: counts.activeStreams - before.activeStreams,
        legacy: counts.legacy - before.legacy,
      }).toEqual({ actions: 0, tasks: 0, draftConfig: 0, experience: 0, otherSeat: 0, targetSeat: 1, activeStreams: 1, legacy: 1 });
      expect(latestText.trim().split(' ')).toHaveLength(100);
    } finally {
      unmount();
      raf.restore();
      await h.dispose();
    }
  });

  it('recomputes useSeatLiveStream immediately when seatId prop switches A -> B on the same component instance', async () => {
    const { h, taskId, leadSeatId: seatA, memberSeatId: seatB, client, emit } = await setupPerfEnv();
    let observed = '',
      activeId: string | null = null;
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
      await waitFor(() => expect(activeId).toBe(taskId));
      act(() => {
        emit('turn/item', textTurnDelta(taskId, seatA, 'alpha', 1001, 'turn-perf' as TurnId));
        emit('turn/item', textTurnDelta(taskId, seatB, 'beta', 1002, 'turn-perf' as TurnId));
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
    const { h, taskId, leadSeatId: seatA, client, emit } = await setupPerfEnv();
    const raf = mockRaf();
    let seatText = '',
      monolithText = '',
      activeId: string | null = null;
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
      await waitFor(() => expect(activeId).toBe(taskId));
      act(() => {
        emit('turn/item', textTurnDelta(taskId, seatA, 'hello-raf', 2001, 'turn-perf' as TurnId));
        emit('engine/event', {
          taskId,
          seatId: seatA,
          event: {
            type: 'raw',
            sessionId: 'ses-perf' as EngineSessionId,
            backend: 'claude-code',
            turnId: null,
            at: 2002,
            native: { ping: true },
          },
        });
      });
      expect(seatText).toBe('hello-raf');
      expect(monolithText).toBe('hello-raf');
    } finally {
      unmount();
      raf.restore();
      await h.dispose();
    }
  });

  it('refreshes draft mentions on client reconnect and preserves existing candidates when seat/updated refresh fails', async () => {
    const h = createKernelTestHarness();
    const dir = '/tmp/swarm-draft-mentions';
    const candA: MentionCandidate = {
      taskId: 't1' as TaskId,
      seatId: 's1' as SeatId,
      handle: '后端A',
      backend: 'codex',
      modelId: 'gpt-6.2-sol',
      effort: 'high',
      runtime: 'idle',
    };
    const candB: MentionCandidate = {
      taskId: 't2' as TaskId,
      seatId: 's2' as SeatId,
      handle: '前端B',
      backend: 'claude-code',
      modelId: 'opus',
      effort: 'high',
      runtime: 'idle',
    };

    let calls1 = 0,
      calls2 = 0,
      failRefresh1 = false;
    const c1 = wrapKernelClient(
      withRpcOverrides(h.client, {
        'task/list': () => [],
        'composer/workspaceMentionCandidates': () => {
          calls1++;
          if (failRefresh1) throw new Error('transient rpc failure');
          return [candA];
        },
      }),
    );
    const c2 = wrapKernelClient(
      withRpcOverrides(h.client, {
        'task/list': () => [],
        'composer/workspaceMentionCandidates': () => (calls2++, [candB]),
      }),
    );

    let draftMentions: MentionCandidate[] = [],
      actions!: ReturnType<typeof useSwarmActions>;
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
      act(() => {
        actions.updateDraftConfig({ projectDir: dir });
      });
      await waitFor(() => expect(draftMentions.map((m) => m.handle)).toEqual(['后端A']));
      expect(calls1).toBe(1);

      failRefresh1 = true;
      act(() => {
        c1.emit('seat/updated', {
          seat: {
            id: 's1' as SeatId,
            taskId: 't1' as TaskId,
            handle: '后端A',
            role: 'member',
            lifecycle: 'active',
            runtime: 'idle',
            model: { backend: 'codex', modelId: 'gpt-6.2-sol', effort: 'high' },
            permission: 'auto_edit',
            currentSessionId: null,
            worktreePath: null,
            createdAt: 1,
            updatedAt: 2,
          } as never,
        });
      });
      await waitFor(() => expect(calls1).toBe(2));
      expect(draftMentions.map((m) => m.handle)).toEqual(['后端A']);

      const origDesktop = window.swarmDesktop;
      type Info = {
        isElectron: boolean;
        kernelReady: boolean;
        kernelError: string | null;
        kernelEntryPath: string | null;
        appVersion: string;
        platform: string;
      };
      const okInfo: Info = {
        isElectron: true,
        kernelReady: true,
        kernelError: null,
        kernelEntryPath: '/k',
        appVersion: '0.1.0',
        platform: 'darwin',
      };
      const statusListeners = new Set<(info: Info) => void>();
      const frameListeners = new Set<(frame: unknown) => void>();
      let activeClient = c1.client;
      window.swarmDesktop = {
        getRuntimeInfo: async () => okInfo,
        retryKernel: async () => okInfo,
        requestKernelPort: async () => ({ ok: true }),
        sendKernelFrame: (frame: { kind: string; id?: number; method?: string; params?: unknown }) => {
          if (frame.kind !== 'req') return;
          void activeClient.call(frame.method as never, frame.params as never).then(
            (result) => frameListeners.forEach((l) => l({ kind: 'res', id: frame.id, ok: true, result })),
            (err) =>
              frameListeners.forEach((l) => l({ kind: 'res', id: frame.id, ok: false, error: { code: 'INTERNAL', message: String(err) } })),
          );
        },
        onKernelFrame: (l: (frame: unknown) => void) => (frameListeners.add(l), () => frameListeners.delete(l)),
        onKernelStatus: (l: (info: Info) => void) => (statusListeners.add(l), () => statusListeners.delete(l)),
      } as unknown as Window['swarmDesktop'];

      const liveStore = new SwarmStore();
      liveStore.start();
      try {
        failRefresh1 = false;
        liveStore.actions.updateDraftConfig({ projectDir: dir });
        await waitFor(() => expect(liveStore.getState().draftMentionCandidates.map((m) => m.handle)).toEqual(['后端A']));
        statusListeners.forEach((l) => l({ ...okInfo, kernelReady: false, kernelError: 'lost' }));
        expect(liveStore.getState().draftMentionCandidates).toEqual([]);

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
