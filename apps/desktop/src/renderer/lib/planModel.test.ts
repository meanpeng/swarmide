import { describe, expect, it } from 'vitest';
import type { PlanStatus, PlanStepMember, PlanStepView, Seat, SeatId, SeatPlanView, SeatRuntime } from '@swarmide/shared';
import { buildLeadBarModel, buildMemberChecklist } from './planModel';

const sid = (s: string) => s as SeatId;
const seat = (id: string, handle: string, patch: Partial<Seat> = {}): Seat =>
  ({
    id: sid(id),
    taskId: 't1',
    handle,
    role: 'member',
    lifecycle: 'active',
    runtime: 'idle',
    ...patch,
  }) as unknown as Seat;
const step = (key: string, status: PlanStatus, members?: PlanStepMember[], title = key): PlanStepView => ({
  key,
  title,
  status,
  startedAt: null,
  completedAt: null,
  ...(members ? { members } : {}),
});
const member = (id: string | null, label: string, state: PlanStepMember['state'] = 'pending'): PlanStepMember => ({
  seatId: id ? sid(id) : null,
  label,
  state,
});
const plan = (steps: PlanStepView[], patch: Partial<SeatPlanView> = {}): SeatPlanView =>
  ({ seatId: sid('lead'), backend: 'claude-code', steps, updatedAt: 1, stale: false, ...patch }) as SeatPlanView;
const running = (id: string, handle: string, runtime: SeatRuntime = 'running') => seat(id, handle, { runtime });

describe('buildLeadBarModel', () => {
  it('degrades to an empty model without a plan, keeping live members visible', () => {
    const a = running('a', '前端');
    for (const p of [null, plan([])]) {
      expect(buildLeadBarModel({ plan: p, seats: [a], activeMemberSeats: [a] })).toEqual({
        hasPlan: false,
        doneCount: 0,
        totalCount: 0,
        currentIndex: -1,
        collapsed: null,
        stages: [],
        offPlanActive: [a],
      });
    }
  });

  it('computes tri-state stages and the collapsed current stage', () => {
    const m = buildLeadBarModel({
      plan: plan([step('s1', 'completed'), step('s2', 'in_progress', undefined, '实现：写代码'), step('s3', 'pending')]),
      seats: [],
      activeMemberSeats: [],
    });
    expect(m).toMatchObject({ hasPlan: true, doneCount: 1, totalCount: 3, currentIndex: 1 });
    expect(m.stages.map((s) => s.status)).toEqual(['completed', 'in_progress', 'pending']);
    expect(m.collapsed).toMatchObject({ index: 1, total: 3, status: 'in_progress', title: '实现：写代码', shortTitle: '实现' });
  });

  it('points at the last stage once everything is completed', () => {
    const m = buildLeadBarModel({ plan: plan([step('a', 'completed'), step('b', 'completed')]), seats: [], activeMemberSeats: [] });
    expect(m.currentIndex).toBe(1);
    expect(m.doneCount).toBe(2);
  });

  it('overrides member state to running for live seats on the current or in-progress stage only', () => {
    const fe = running('fe', '前端'),
      qa = running('qa', '测试', 'queued'),
      be = running('be', '后端', 'awaiting_approval');
    const idle = seat('idle', '闲人');
    const m = buildLeadBarModel({
      plan: plan([
        step('s1', 'completed', [member('be', '后端', 'done')]),
        step('s2', 'in_progress', [member('fe', '前端'), member('qa', '测试'), member('idle', '闲人', 'done')]),
        step('s3', 'pending', [member('fe', '前端')]),
      ]),
      seats: [fe, qa, be, idle],
      activeMemberSeats: [fe, qa, be],
    });
    expect(m.stages[0]!.members[0]!.state).toBe('done');
    expect(m.stages[1]!.members.map((x) => x.state)).toEqual(['running', 'running', 'done']);
    expect(m.stages[2]!.members[0]!.state).toBe('pending');
  });

  it('shows the latest handle plus seat flags, and attaches activity only to running members', () => {
    const fe = running('fe', '前端-新名', 'running');
    const tmp = seat('tmp', '临时', { ephemeral: true });
    const m = buildLeadBarModel({
      plan: plan([step('s1', 'in_progress', [member('fe', '前端'), member('tmp', '临时')])]),
      seats: [fe, tmp],
      activeMemberSeats: [fe],
      activityBySeatId: { fe: '编辑 App.tsx', tmp: '不应出现' },
    });
    const [a, b] = m.collapsed!.members;
    expect(a).toMatchObject({
      label: '前端-新名',
      runtime: 'running',
      ephemeral: false,
      dismissed: false,
      state: 'running',
      activity: '编辑 App.tsx',
    });
    expect(b).toMatchObject({ label: '临时', ephemeral: true, state: 'pending' });
    expect(b).not.toHaveProperty('activity');
  });

  it('never leaves a dismissed seat in the running state', () => {
    const gone = seat('gone', '已解散', { lifecycle: 'dismissed', runtime: 'running' });
    const m = buildLeadBarModel({
      plan: plan([
        step('s1', 'completed', [member('gone', '已解散', 'running')]),
        step('s2', 'in_progress', [member('gone', '已解散', 'running')]),
      ]),
      seats: [gone],
      activeMemberSeats: [gone],
    });
    expect(m.stages[0]!.members[0]).toMatchObject({ state: 'done', dismissed: true });
    expect(m.stages[1]!.members[0]).toMatchObject({ state: 'pending', dismissed: true });
    expect(m.offPlanActive).toEqual([]);
  });

  it('keeps unresolved members as stored by the plan', () => {
    const m = buildLeadBarModel({
      plan: plan([step('s1', 'in_progress', [member(null, '未知', 'pending'), member('missing', '丢失', 'done')])]),
      seats: [],
      activeMemberSeats: [],
    });
    expect(m.collapsed!.members).toEqual([
      { seatId: null, label: '未知', state: 'pending', runtime: null, ephemeral: false, dismissed: false },
      { seatId: sid('missing'), label: '丢失', state: 'done', runtime: null, ephemeral: false, dismissed: false },
    ]);
  });

  it('reports live members missing from the collapsed stage as offPlanActive', () => {
    const fe = running('fe', '前端'),
      be = running('be', '后端'),
      qa = running('qa', '测试');
    const m = buildLeadBarModel({
      plan: plan([
        step('s1', 'completed', [member('be', '后端', 'done')]),
        step('s2', 'in_progress', [member('fe', '前端')]),
        step('s3', 'pending'),
      ]),
      seats: [fe, be, qa],
      activeMemberSeats: [fe, be, qa],
    });
    expect(m.offPlanActive.map((s) => s.id)).toEqual(['be', 'qa']);
    // Stage marked completed while a member still runs: it is current (last) and the member is still surfaced.
    const done = buildLeadBarModel({ plan: plan([step('a', 'completed')]), seats: [fe], activeMemberSeats: [fe] });
    expect(done.offPlanActive).toEqual([fe]);
  });
});

describe('buildMemberChecklist', () => {
  it('returns null for missing, stale or empty plans', () => {
    expect(buildMemberChecklist(null)).toBeNull();
    expect(buildMemberChecklist(plan([]))).toBeNull();
    expect(buildMemberChecklist(plan([step('a', 'pending')], { stale: true }))).toBeNull();
  });

  it('computes progress and the current step', () => {
    const steps = [step('a', 'completed'), step('b', 'in_progress', undefined, '联调: 接口'), step('c', 'pending')];
    expect(buildMemberChecklist(plan(steps))).toEqual({
      doneCount: 1,
      totalCount: 3,
      currentIndex: 1,
      currentStep: steps[1],
      shortTitle: '联调',
      items: steps,
    });
  });
});
