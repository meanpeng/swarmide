import { attentionFixture } from '../test/componentTestHelpers';
import type { AssignmentId, AssignmentView, BoardEvent, BoardSeq, GateView, TaskId, TaskSummary } from '@swarmide/shared';
import { render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { createKernelTestHarness, seedStandardWorkspace, wrapKernelClient } from '../test/kernelTestHarness';
import { ActionDock } from '../components/ActionDock';
import { AskUserPanel } from '../components/cards/AskUserPanel';
import { SwarmProvider } from './SwarmContext';
import { SwarmStore } from './SwarmStore';
import { applyBoardEventToSnapshot } from './taskState';

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const callsOf = (calls: { method: string; params: unknown }[], method: string, from = 0) =>
  calls.slice(from).filter((c) => c.method === method);

const makeGateView = (
  taskId: TaskId,
  seq: number,
  lane: GateView['lane'],
  kind: GateView['kind'],
  payload: Record<string, unknown>,
  title = `${kind} #${seq}`,
) =>
  attentionFixture({
    taskId,
    seq: seq as BoardSeq,
    kind,
    lane,
    status: 'pending',
    owner: lane === 'lead' ? 'lead' : 'user',
    title,
    payload,
    createdAt: 1000 + seq,
    updatedAt: 1000 + seq,
  });

describe('Wave 3C narrow incremental projections & authoritative GateView consumption', () => {
  it('applies taskSummary/updated in-place (upsert, reorder, archive/null removal) with out-of-order protection and zero task/list calls', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    const { client, emit, calls } = wrapKernelClient(h.client);
    const store = new SwarmStore({ injectedClient: client, batchMode: 'sync' });
    store.start();
    await waitFor(() => expect(store.getState().loading).toBe(false));

    const before = calls.length;
    const baseUi = store.getState().tasks.find((t) => t.id === seed.taskUiId)!;
    const baseSolo = store.getState().tasks.find((t) => t.id === seed.taskSoloId)!;
    expect(store.getState().tasks[0]?.id).toBe(seed.taskUiId);

    // 1. Upsert existing task with newer updatedAt moves it to the top and recomputes globalPendingCount.
    const bumpedSolo: TaskSummary = {
      ...baseSolo,
      title: '排到最前',
      todoCount: 2,
      updatedAt: baseUi.updatedAt + 5000,
    };
    emit('taskSummary/updated', { taskId: seed.taskSoloId, summary: bumpedSolo }, 900);
    expect(store.getState().tasks[0]?.id).toBe(seed.taskSoloId);
    expect(store.getState().tasks[0]?.title).toBe('排到最前');
    expect(store.getState().globalPendingCount).toBe(2);

    // 2. Out-of-order older eventSeq for same taskId is dropped.
    emit(
      'taskSummary/updated',
      { taskId: seed.taskSoloId, summary: { ...baseSolo, title: '乱序旧标题', updatedAt: baseUi.updatedAt + 9999 } },
      850,
    );
    expect(store.getState().tasks[0]?.title).toBe('排到最前');

    // 3. Brand-new task inserted via taskSummary/updated.
    const freshId = 'task-brand-new' as TaskId;
    const freshSummary: TaskSummary = {
      id: freshId,
      title: '新创建任务',
      status: 'active',
      projectDir: null,
      avatarSlots: {},
      memberHandles: [],
      anyRunning: true,
      todoCount: 0,
      failedSeatCount: 0,
      activityState: 'idle',
      backgroundTaskCount: 0,
      lastResultAt: null,
      updatedAt: baseUi.updatedAt + 10_000,
    };
    emit('taskSummary/updated', { taskId: freshId, summary: freshSummary }, 901);
    expect(store.getState().tasks[0]?.id).toBe(freshId);

    // 4. Archived summary and null summary remove tasks cleanly.
    emit('taskSummary/updated', { taskId: freshId, summary: { ...freshSummary, status: 'archived' } }, 902);
    expect(store.getState().tasks.some((t) => t.id === freshId)).toBe(false);
    emit('taskSummary/updated', { taskId: seed.taskSoloId, summary: null }, 903);
    expect(store.getState().tasks.some((t) => t.id === seed.taskSoloId)).toBe(false);
    expect(store.getState().globalPendingCount).toBe(0);

    expect(callsOf(calls, 'task/list', before)).toHaveLength(0);
    store.dispose();
  });

  it('folds in-flight taskSummary/updated (same-updatedAt count changes and removals) over a stale task/list response', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    let holdList: ReturnType<typeof deferred<void>> | null = null;
    const { client, emit } = wrapKernelClient(h.client, ((method: string, _params: unknown, fb: () => Promise<unknown>) => {
      if (method === 'task/list' && holdList) {
        const g = holdList;
        holdList = null;
        // Snapshot the stale list before waiting on the gate.
        return fb().then(async (list) => {
          await g.promise;
          return list;
        });
      }
      return fb();
    }) as never);
    const store = new SwarmStore({ injectedClient: client, batchMode: 'sync' });
    store.start();
    await waitFor(() => expect(store.getState().loading).toBe(false));

    const baseUi = store.getState().tasks.find((t) => t.id === seed.taskUiId)!;
    const gate = deferred<void>();
    holdList = gate;
    const refreshing = store.actions.refreshTaskList();
    await waitFor(() => expect(holdList).toBeNull());

    // While task/list is in flight:
    // 1) Count fields change on taskUiId while updatedAt stays identical.
    emit(
      'taskSummary/updated',
      {
        taskId: seed.taskUiId,
        summary: { ...baseUi, todoCount: 4, updatedAt: baseUi.updatedAt },
      },
      920,
    );
    // 2) taskSoloId is removed (null summary).
    emit('taskSummary/updated', { taskId: seed.taskSoloId, summary: null }, 921);

    // Resolve the stale task/list containing the old counts and taskSoloId.
    gate.resolve();
    await refreshing;

    const uiAfter = store.getState().tasks.find((t) => t.id === seed.taskUiId)!;
    expect(uiAfter.todoCount).toBe(4);
    expect(store.getState().globalPendingCount).toBe(4);
    expect(store.getState().tasks.some((t) => t.id === seed.taskSoloId)).toBe(false);
    store.dispose();
  });

  it('updates assignments, idleRoster, and pendingGateViews with cross-task isolation, out-of-order rejection, and in-flight bundle folding', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    let holdTaskGet: ReturnType<typeof deferred<void>> | null = null;
    const { client, emit, calls } = wrapKernelClient(h.client, ((
      method: string,
      params: { taskId?: TaskId },
      fb: () => Promise<unknown>,
    ) => {
      if (method === 'task/get' && holdTaskGet && params.taskId === seed.taskSoloId) {
        const g = holdTaskGet;
        holdTaskGet = null;
        return fb().then(async (snap) => {
          await g.promise;
          return snap;
        });
      }
      return fb();
    }) as never);
    const store = new SwarmStore({ injectedClient: client, batchMode: 'sync' });
    store.start();
    await waitFor(() => expect(store.getState().snapshot?.task.id).toBe(seed.taskUiId));

    const before = calls.length;
    const newAsg: AssignmentView = {
      taskId: seed.taskUiId,
      authorSeatId: seed.backendId,
      id: 'asg-narrow' as AssignmentId,
      state: 'in_review',
      reviewRound: 2,
      title: '窄增量派活',
      updatedAt: Date.now(),
      createdAt: Date.now(),
      rounds: [],
      handoffSeq: null,
      totalBlockers: 0,
      checkerSeatIds: [],
    };
    const soloAsg = { ...newAsg, taskId: seed.taskSoloId, authorSeatId: seed.soloLeadId };

    // Cross-task events for taskSoloId while taskUiId is active must NOT touch active snapshot.
    emit('assignment/updated', { taskId: seed.taskSoloId, assignment: soloAsg }, 900);
    emit('idleRoster/updated', { taskId: seed.taskSoloId, idleSeatIds: [seed.soloLeadId] }, 901);
    emit(
      'attention/updated',
      {
        taskId: seed.taskSoloId,
        items: [
          makeGateView(seed.taskSoloId, 50, 'decision', 'quota_blocked', {
            type: 'quota_blocked',
            status: 'pending',
            seatId: seed.soloLeadId,
            seatHandle: '主理',
            backend: 'claude-code',
            modelId: 'opus',
            resetsAt: null,
            reason: 'quota',
          }),
        ],
      },
      902,
    );
    expect(store.getState().snapshot?.assignments.some((a) => a.id === newAsg.id)).toBe(false);
    expect(store.getState().snapshot?.idleRosterSeatIds).not.toContain(seed.soloLeadId);
    expect(store.getState().snapshot?.attention).toEqual([]);

    // Active task updates replace full value; older eventSeq is rejected.
    emit('assignment/updated', { taskId: seed.taskUiId, assignment: newAsg }, 910);
    expect(store.getState().snapshot?.assignments.find((a) => a.id === newAsg.id)).toEqual(newAsg);
    emit('assignment/updated', { taskId: seed.taskUiId, assignment: { ...newAsg, state: 'cancelled' } }, 905);
    expect(store.getState().snapshot?.assignments.find((a) => a.id === newAsg.id)).toEqual(newAsg);

    emit('idleRoster/updated', { taskId: seed.taskUiId, idleSeatIds: [seed.ideaId] }, 911);
    expect(store.getState().snapshot?.idleRosterSeatIds).toEqual([seed.ideaId]);
    emit('idleRoster/updated', { taskId: seed.taskUiId, idleSeatIds: [] }, 906);
    expect(store.getState().snapshot?.idleRosterSeatIds).toEqual([seed.ideaId]);

    // In-flight loadBundle folds post-snapshot narrow events that race task/get.
    const gate = deferred<void>();
    holdTaskGet = gate;
    const switching = store.actions.selectTask(seed.taskSoloId);
    await waitFor(() => expect(holdTaskGet).toBeNull());
    const raceGate = makeGateView(seed.taskSoloId, 77, 'decision', 'ask_user', {
      type: 'ask_user',
      status: 'pending',
      questions: [{ question: '竞态中到达的问题？', options: ['是', '否'] }],
    });
    emit('assignment/updated', { taskId: seed.taskSoloId, assignment: soloAsg }, 950);
    emit('idleRoster/updated', { taskId: seed.taskSoloId, idleSeatIds: [seed.soloLeadId] }, 951);
    emit('attention/updated', { taskId: seed.taskSoloId, items: [raceGate] }, 952);
    gate.resolve();
    await switching;

    expect(store.getState().snapshot?.task.id).toBe(seed.taskSoloId);
    expect(store.getState().snapshot?.assignments.find((a) => a.id === soloAsg.id)).toEqual(soloAsg);
    expect(store.getState().snapshot?.idleRosterSeatIds).toEqual([seed.soloLeadId]);
    expect(store.getState().snapshot?.attention?.map((g) => g.id)).toEqual([77]);
    expect(callsOf(calls, 'task/get', before).filter((c) => (c.params as { taskId: TaskId }).taskId === seed.taskUiId)).toHaveLength(0);
    store.dispose();
  });

  it('drives decision and lead lanes purely from attention/updated without local gate reclassification in taskState', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    const { client, emit } = wrapKernelClient(h.client);

    // 1. Unit proof: applyBoardEventToSnapshot only updates headSeq, never classifies gate events locally.
    const snap = await h.client.call('task/get', { taskId: seed.taskUiId });
    const rawGateEv: BoardEvent = {
      taskId: seed.taskUiId,
      seq: 500 as BoardSeq,
      kind: 'gate',
      from: { kind: 'kernel' },
      to: [],
      body: '未走 attention/updated 的原始看板门禁',
      refs: [],
      fromSnapshot: null,
      payload: {
        type: 'quota_blocked',
        status: 'pending',
        seatId: seed.leadId,
        seatHandle: '主理',
        backend: 'claude-code',
        modelId: 'opus',
        resetsAt: null,
        reason: 'quota',
      },
      turnId: null,
      kernelTurnId: null,
      createdAt: Date.now(),
    };
    const afterBoard = applyBoardEventToSnapshot(snap, rawGateEv);
    expect(afterBoard.headSeq).toBe(500);
    expect(afterBoard.attention).toEqual([]);

    // 2. Component proof: ActionDock & AskUserPanel react to attention/updated across decision and lead lanes.
    render(
      <SwarmProvider injectedClient={client}>
        <AskUserPanel />
        <ActionDock />
      </SwarmProvider>,
    );
    await waitFor(() => expect(screen.queryByTestId('composer-action-dock')).not.toBeInTheDocument());

    const decisionAsk = makeGateView(seed.taskUiId, 601, 'decision', 'ask_user', {
      type: 'ask_user',
      status: 'pending',
      questions: [{ question: '选择部署策略？', options: ['灰度', '全量'] }],
    });
    const leadAsk = makeGateView(seed.taskUiId, 602, 'lead', 'ask_user', {
      type: 'ask_user',
      status: 'pending',
      decisionOwner: 'lead',
      questions: [{ question: '仅主控可见问题', options: ['A'] }],
    });
    // Only lead-lane gate -> hidden from both AskUserPanel and ActionDock.
    emit('attention/updated', { taskId: seed.taskUiId, items: [leadAsk] }, 960);
    expect(screen.queryByTestId('ask-user-panel')).not.toBeInTheDocument();
    expect(screen.queryByTestId('composer-action-dock')).not.toBeInTheDocument();

    // The separate question panel handles user-owned questions.
    emit('attention/updated', { taskId: seed.taskUiId, items: [decisionAsk, leadAsk] }, 961);
    expect(await screen.findByTestId('ask-user-panel')).toHaveTextContent('选择部署策略？');
    expect(screen.getByTestId('ask-user-panel')).not.toHaveTextContent('仅主控可见问题');
    expect(screen.queryByTestId('composer-action-dock')).not.toBeInTheDocument();

    // Clearing via attention/updated removes both surfaces immediately.
    emit('attention/updated', { taskId: seed.taskUiId, items: [] }, 962);
    await waitFor(() => expect(screen.queryByTestId('ask-user-panel')).not.toBeInTheDocument());
    await waitFor(() => expect(screen.queryByTestId('composer-action-dock')).not.toBeInTheDocument());
  });
});
