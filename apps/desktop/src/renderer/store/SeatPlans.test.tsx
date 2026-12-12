import { waitFor } from '@testing-library/react';
import type { SeatId, SeatPlanView, TaskId } from '@swarmide/shared';
import { describe, expect, it } from 'vitest';
import { createKernelTestHarness, seedStandardWorkspace, wrapKernelClient } from '../test/kernelTestHarness';
import { SwarmStore } from './SwarmStore';

const plan = (seatId: SeatId, titles: string[], updatedAt = 1): SeatPlanView => ({
  seatId,
  backend: 'claude-code',
  updatedAt,
  stale: false,
  steps: titles.map((title, i) => ({
    key: `${title}#${i}`,
    title,
    status: i === 0 ? 'in_progress' : 'pending',
    startedAt: null,
    completedAt: null,
  })),
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function setup() {
  const h = createKernelTestHarness();
  const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
  const seeded: Record<string, SeatPlanView[]> = {};
  const hold: { gate: ReturnType<typeof deferred<void>> | null; taskId: TaskId | null } = { gate: null, taskId: null };
  const { client, emit } = wrapKernelClient(h.client, ((method: string, params: { taskId?: TaskId }, fb: () => Promise<unknown>) => {
    if (method !== 'task/get') return fb();
    const gate = hold.taskId === params.taskId ? hold.gate : null;
    if (gate) hold.gate = null;
    return fb().then(async (snap) => {
      if (gate) await gate.promise;
      const plans = seeded[params.taskId as string];
      return plans ? { ...(snap as object), seatPlans: plans } : snap;
    });
  }) as never);
  const store = new SwarmStore({ injectedClient: client, batchMode: 'sync' });
  return { seed, seeded, hold, emit, store };
}

describe('SwarmStore seatPlans slice', () => {
  it('hydrates from task/get, applies seatPlan/updated incrementally, deletes on null and rejects stale / cross-task events', async () => {
    const { seed, seeded, emit, store } = await setup();
    const lead = seed.leadId,
      be = seed.backendId;
    seeded[seed.taskUiId] = [plan(be, ['初始 A', '初始 B'])];
    store.start();
    await waitFor(() => expect(store.getState().snapshot?.task.id).toBe(seed.taskUiId));
    expect(Object.keys(store.getState().seatPlans)).toEqual([be]);

    emit('seatPlan/updated', { taskId: seed.taskUiId, seatId: lead, plan: plan(lead, ['主控阶段']) }, 910);
    expect(Object.keys(store.getState().seatPlans).sort()).toEqual([be, lead].sort());
    expect(store.getState().seatPlans[lead]!.steps[0]!.title).toBe('主控阶段');

    // Overwrite replaces the whole value; older eventSeq is rejected.
    emit('seatPlan/updated', { taskId: seed.taskUiId, seatId: lead, plan: plan(lead, ['主控阶段 v2']) }, 920);
    emit('seatPlan/updated', { taskId: seed.taskUiId, seatId: lead, plan: plan(lead, ['过期']) }, 915);
    expect(store.getState().seatPlans[lead]!.steps[0]!.title).toBe('主控阶段 v2');

    // Other tasks never touch the active map.
    emit('seatPlan/updated', { taskId: seed.taskSoloId, seatId: seed.soloLeadId, plan: plan(seed.soloLeadId, ['别的任务']) }, 930);
    expect(store.getState().seatPlans[seed.soloLeadId]).toBeUndefined();

    // null deletes; a late older event cannot resurrect the tombstoned seat.
    emit('seatPlan/updated', { taskId: seed.taskUiId, seatId: lead, plan: null }, 940);
    expect(store.getState().seatPlans[lead]).toBeUndefined();
    emit('seatPlan/updated', { taskId: seed.taskUiId, seatId: lead, plan: plan(lead, ['复活']) }, 935);
    expect(store.getState().seatPlans[lead]).toBeUndefined();
    expect(Object.keys(store.getState().seatPlans)).toEqual([be]);

    // Deleting an unknown seat keeps the same reference (no re-render).
    const before = store.getState().seatPlans;
    emit('seatPlan/updated', { taskId: seed.taskUiId, seatId: 'ghost' as SeatId, plan: null }, 950);
    expect(store.getState().seatPlans).toBe(before);
    store.dispose();
  });

  it('clears on task switch and draft, and refresh re-hydrates from the snapshot', async () => {
    const { seed, seeded, emit, store } = await setup();
    seeded[seed.taskUiId] = [plan(seed.backendId, ['A'])];
    store.start();
    await waitFor(() => expect(store.getState().snapshot?.task.id).toBe(seed.taskUiId));
    expect(Object.keys(store.getState().seatPlans)).toEqual([seed.backendId]);

    await store.actions.selectTask(seed.taskSoloId);
    expect(store.getState().snapshot?.task.id).toBe(seed.taskSoloId);
    expect(store.getState().seatPlans).toEqual({});

    seeded[seed.taskSoloId] = [plan(seed.soloLeadId, ['Solo'])];
    emit('seatPlan/updated', { taskId: seed.taskSoloId, seatId: seed.soloLeadId, plan: plan(seed.soloLeadId, ['Solo live']) }, 960);
    expect(store.getState().seatPlans[seed.soloLeadId]!.steps[0]!.title).toBe('Solo live');
    await store.actions.refreshActiveSnapshot();
    expect(store.getState().seatPlans[seed.soloLeadId]!.steps[0]!.title).toBe('Solo');

    store.actions.startDraftTask();
    expect(store.getState().activeTaskId).toBeNull();
    expect(store.getState().seatPlans).toEqual({});
    store.dispose();
  });

  it('does not leak the old task into a switch in flight, and folds events racing the new task/get', async () => {
    const { seed, seeded, hold, emit, store } = await setup();
    seeded[seed.taskUiId] = [plan(seed.backendId, ['UI 任务'])];
    seeded[seed.taskSoloId] = [plan(seed.soloLeadId, ['Solo 快照'])];
    store.start();
    await waitFor(() => expect(store.getState().snapshot?.task.id).toBe(seed.taskUiId));

    const gate = deferred<void>();
    hold.gate = gate;
    hold.taskId = seed.taskSoloId;
    const switching = store.actions.selectTask(seed.taskSoloId);
    expect(store.getState().seatPlans).toEqual({});

    // Old-task event after the switch started is ignored; new-task events during the fetch are folded after hydration.
    emit('seatPlan/updated', { taskId: seed.taskUiId, seatId: seed.backendId, plan: plan(seed.backendId, ['旧任务迟到']) }, 970);
    emit('seatPlan/updated', { taskId: seed.taskSoloId, seatId: seed.soloLeadId, plan: plan(seed.soloLeadId, ['Solo 竞态']) }, 971);
    expect(store.getState().seatPlans).toEqual({});
    gate.resolve();
    await switching;

    expect(store.getState().snapshot?.task.id).toBe(seed.taskSoloId);
    expect(Object.keys(store.getState().seatPlans)).toEqual([seed.soloLeadId]);
    expect(store.getState().seatPlans[seed.soloLeadId]!.steps[0]!.title).toBe('Solo 竞态');
    store.dispose();
  });
});
