import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {
  BoardEvent,
  PlanStatus,
  PlanStepMember,
  PlanStepView,
  Seat,
  SeatId,
  SeatPlanView,
  TaskId,
  TaskActivityView,
} from '@swarmide/shared';
import { buildLeadBarModel, buildMemberChecklist } from '../../lib/planModel';
import { makeBoardEvent, makeSeat, makeToolStep } from '../../test/componentTestHelpers';
import type { LiveSeatStream } from '../../store/SwarmContext';
import { PlanDrawer } from './PlanDrawer';
import { MemberPlanChecklist } from './MemberPlanChecklist';
import { TeamStatusBar } from './TeamStatusBar';
import { describeRunningStep, WorkStepList } from './WorkSteps';
import { isPlanToolName } from './toolMeta';
import { isSilentTimelineEvent } from './mainline';

const store = vi.hoisted(() => ({ plans: {} as Record<string, SeatPlanView>, streams: {} as Record<string, LiveSeatStream> }));
vi.mock('../../store/SwarmContext', () => ({
  useSeatPlan: (id: string | null | undefined) => (id ? (store.plans[id] ?? null) : null),
  useActiveLiveStreams: () => store.streams,
}));

const TASK = 'tsk' as TaskId;
const LEAD = 'lead' as SeatId;
const seat = (id: string, handle: string, runtime: Seat['runtime'], over: Partial<Seat> = {}) =>
  makeSeat({ id: id as SeatId, taskId: TASK, handle, runtime, ...over });
const member = (seatId: string, label: string, state: PlanStepMember['state']): PlanStepMember => ({
  seatId: seatId as SeatId,
  label,
  state,
});
const step = (key: string, status: PlanStatus, title: string, members?: PlanStepMember[]): PlanStepView => ({
  key,
  title,
  status,
  startedAt: null,
  completedAt: null,
  ...(members ? { members } : {}),
});
const plan = (seatId: SeatId, steps: PlanStepView[], stale = false): SeatPlanView => ({
  seatId,
  backend: 'claude-code',
  steps,
  updatedAt: 1,
  stale,
});

const seats = [
  seat('lead', '主控', 'running', { role: 'lead' }),
  seat('ui', '界面视图', 'running'),
  seat('core', '内核开发', 'idle'),
  seat('qa', '测试', 'idle'),
  seat('ops', '运维', 'running'),
  seat('gone', '旧成员', 'idle', { lifecycle: 'dismissed' }),
];
const leadPlan = plan(LEAD, [
  step('s1', 'completed', '梳理三端计划契约', [member('core', '内核开发', 'done')]),
  step('s2', 'in_progress', '实现计划抽屉：收起态与展开态时间轴', [
    member('ui', '界面视图', 'running'),
    member('core', '内核开发', 'done'),
    member('qa', '测试', 'pending'),
    member('gone', '旧成员', 'pending'),
  ]),
  step('s3', 'pending', '全仓验证', [member('qa', '测试', 'pending')]),
  step('s4', 'pending', '交付'),
]);
const leadModel = (activity: Record<string, string> = {}) =>
  buildLeadBarModel({
    plan: leadPlan,
    seats,
    activeMemberSeats: seats.filter((s) => s.role === 'member' && s.runtime === 'running'),
    activityBySeatId: activity,
  });

describe('PlanDrawer (lead view)', () => {
  it('collapsed: shows only the current stage short title and its members with distinct states', () => {
    render(<PlanDrawer model={leadModel({ ui: '正在编辑 api.ts' })} onOpenSeat={vi.fn()} />);
    const bar = screen.getByTestId('plan-drawer-collapsed');
    expect(within(bar).getByTestId('plan-progress')).toHaveTextContent('1/4');
    expect(within(bar).getByTestId('plan-drawer-title')).toHaveTextContent(leadModel().collapsed!.shortTitle);
    expect(bar).not.toHaveTextContent('全仓验证');
    const members = within(bar).getByTestId('plan-drawer-members');
    expect(within(members).getByTestId('plan-member-ui')).toHaveAttribute('data-state', 'running');
    expect(within(members).getByTestId('plan-member-ui')).toHaveTextContent('正在编辑 api.ts');
    expect(within(members).getByTestId('plan-member-core')).toHaveAttribute('data-state', 'done');
    expect(within(members).getByTestId('plan-member-qa')).toHaveAttribute('data-state', 'pending');
    expect(within(members).getByTestId('plan-member-gone')).toHaveAttribute('data-state', 'dismissed');
    expect(within(members).getByTestId('plan-member-gone')).toHaveTextContent('已离开');
  });

  it('keeps live off-plan members visible and opens a member on click without toggling', async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    render(<PlanDrawer model={leadModel()} activityBySeatId={{ ops: '正在运行 $ npm test' }} onOpenSeat={onOpen} />);
    expect(screen.getByTestId('plan-off-plan-ops')).toHaveTextContent('@运维正在运行 $ npm test');
    await user.click(screen.getByTestId('plan-member-ui'));
    expect(onOpen).toHaveBeenCalledWith('ui');
    expect(screen.queryByTestId('plan-drawer-panel')).toBeNull();
  });

  it('expands into a timeline of every stage with three states, and collapses back by keyboard', async () => {
    const user = userEvent.setup();
    render(<PlanDrawer model={leadModel()} onOpenSeat={vi.fn()} />);
    const toggle = screen.getByTestId('plan-drawer-toggle');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    toggle.focus();
    await user.keyboard('{Enter}');
    const panel = screen.getByTestId('plan-drawer-panel');
    expect(panel).toHaveTextContent('任务计划· 1/4 阶段');
    expect(['0', '1', '2', '3'].map((i) => screen.getByTestId(`plan-stage-${i}`).getAttribute('data-status'))).toEqual([
      'completed',
      'in_progress',
      'pending',
      'pending',
    ]);
    expect(screen.getByTestId('plan-stage-3')).toHaveTextContent('4. 交付');
    expect(within(screen.getByTestId('plan-stage-3')).queryByRole('button')).toBeNull();
    expect(screen.getByTestId('plan-off-plan')).toHaveTextContent('@运维');
    const collapse = screen.getByTestId('plan-drawer-collapse');
    expect(collapse).toHaveAttribute('aria-expanded', 'true');
    expect(collapse).toHaveFocus();
    await user.keyboard(' ');
    expect(screen.getByTestId('plan-drawer-collapsed')).toBeInTheDocument();
    expect(screen.getByTestId('plan-drawer-toggle')).toHaveFocus();
    expect(screen.getAllByRole('button').filter((b) => b.hasAttribute('aria-expanded'))).toHaveLength(1);
  });

  it('shows a done badge once every stage is completed', () => {
    const done = plan(LEAD, [step('a', 'completed', '甲'), step('b', 'completed', '乙')]);
    render(<PlanDrawer model={buildLeadBarModel({ plan: done, seats, activeMemberSeats: [] })} onOpenSeat={vi.fn()} />);
    expect(screen.getByTestId('plan-progress')).toHaveTextContent('2/2');
    expect(screen.getByTestId('plan-progress').className).toContain('text-success');
  });
});

describe('MemberPlanChecklist (member view)', () => {
  const memberPlan = plan('ui' as SeatId, [
    step('a', 'completed', '读代码'),
    step('b', 'in_progress', '写抽屉组件'),
    step('c', 'pending', '补测试'),
  ]);

  it('shows a one-line checklist without a member column and toggles open', async () => {
    const user = userEvent.setup();
    render(<MemberPlanChecklist model={buildMemberChecklist(memberPlan)} handle="界面视图" />);
    expect(screen.getByTestId('member-plan-progress')).toHaveTextContent('1/3');
    expect(screen.getByTestId('member-plan-title')).toHaveTextContent('写抽屉组件');
    await user.click(screen.getByTestId('member-plan-toggle'));
    const panel = screen.getByTestId('member-plan-panel');
    expect(panel).toHaveTextContent('@界面视图 的执行计划· 1/3');
    expect(screen.getByTestId('member-plan-step-1')).toHaveTextContent('写抽屉组件进行中');
    expect(screen.getByTestId('member-plan-step-2')).toHaveAttribute('data-status', 'pending');
    expect(within(panel).queryByTestId(/plan-member-/)).toBeNull();
    expect(screen.getByRole('button', { name: '收起执行计划' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(screen.queryByTestId('member-plan-panel')).toBeNull();
    expect(screen.getByTestId('member-plan-toggle')).toHaveFocus();
  });

  it('keeps long step titles untruncated by shortTitle in collapsed member checklist and restricts hover highlight to icon', () => {
    const longTitle = 'Run full verification and submit review for bootstrap optimizations';
    const longPlan = plan('ui' as SeatId, [step('a', 'in_progress', longTitle)]);
    render(<MemberPlanChecklist model={buildMemberChecklist(longPlan)} handle="界面视图" />);
    expect(screen.getByTestId('member-plan-title')).toHaveTextContent(longTitle);
    expect(screen.getByTestId('member-plan-toggle').className).not.toContain('hover:bg-accent');
  });

  it('renders nothing for a stale plan or no plan', () => {
    const { container, rerender } = render(<MemberPlanChecklist model={buildMemberChecklist({ ...memberPlan, stale: true })} handle="x" />);
    expect(container).toBeEmptyDOMElement();
    rerender(<MemberPlanChecklist model={buildMemberChecklist(null)} handle="x" />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('TeamStatusBar container', () => {
  beforeEach(() => {
    store.plans = {};
    store.streams = {};
  });
  const activity: TaskActivityView = {
    state: 'running',
    waitingFor: [],
    background: {},
    compacting: {},
    openAssignments: 0,
    leadStopReason: null,
  };
  const props = { activity, taskId: TASK, allSeats: seats, leadSeatId: LEAD, onOpenSeat: vi.fn() };

  it('uses the lead plan drawer on the mainline and fills live activity from streams', () => {
    store.plans = { lead: leadPlan };
    store.streams = {
      ui: {
        taskId: TASK,
        text: '',
        thought: '',
        lastLine: '',
        updatedAt: 1,
        activeTools: [],
        steps: [
          makeToolStep({ toolCallId: 'p', name: 'TodoWrite', status: 'in_progress' }),
          makeToolStep({
            toolCallId: 'e',
            name: 'Edit',
            toolKind: 'edit',
            status: 'in_progress',
            input: { file_path: '/r/api.ts', old_string: 'a', new_string: 'b' },
          }),
        ],
      },
    };
    render(<TeamStatusBar {...props} focusSeatId={null} />);
    expect(screen.queryByTestId('team-status-bar')).toBeNull();
    expect(screen.getByTestId('plan-member-ui')).toHaveTextContent('正在编辑 api.ts');
  });

  it('falls back to the running-member status bar without a lead plan', () => {
    render(<TeamStatusBar {...props} focusSeatId={null} />);
    expect(screen.queryByTestId('plan-drawer')).toBeNull();
    expect(screen.getByTestId('team-status-ui')).toBeInTheDocument();
    expect(screen.getByTestId('team-status-ops')).toBeInTheDocument();
  });

  it('shows the activity line above the plan and a background member as still running', () => {
    store.plans = { lead: leadPlan };
    const idle = seats.map((s) => (s.id === 'ui' ? { ...s, runtime: 'idle' as const } : s));
    render(
      <TeamStatusBar
        {...props}
        allSeats={idle}
        focusSeatId={null}
        activity={{
          ...activity,
          background: { ['ui' as SeatId]: 2 },
          waitingFor: [{ seatId: 'ui' as SeatId, assignmentId: null, reason: 'work' }],
        }}
      />,
    );
    expect(screen.getByTestId('plan-drawer')).toBeInTheDocument();
    expect(screen.getByTestId('plan-member-ui')).toHaveTextContent('后台运行 2 项');
    expect(screen.getByTestId('task-activity-line')).toHaveTextContent('实现');
  });

  it('shows the focused member checklist only, and nothing when it has no plan', () => {
    store.plans = { lead: leadPlan, ui: plan('ui' as SeatId, [step('a', 'in_progress', '写组件')]) };
    const { rerender, container } = render(<TeamStatusBar {...props} focusSeatId={'ui' as SeatId} />);
    expect(screen.getByTestId('member-plan-checklist')).toBeInTheDocument();
    expect(screen.queryByTestId('plan-drawer')).toBeNull();
    rerender(<TeamStatusBar {...props} focusSeatId={'qa' as SeatId} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<TeamStatusBar {...props} focusSeatId={LEAD} />);
    expect(screen.getByTestId('plan-drawer')).toBeInTheDocument();
  });
});

describe('plan tool calls stay out of the operation stream', () => {
  it.each([
    ['update_steps', true],
    ['TodoWrite', true],
    ['todowrite', true],
    ['TaskCreate', true],
    ['TaskUpdate', true],
    ['TaskList', true],
    ['TaskGet', true],
    ['mcp__x__TodoWrite', true],
    ['update_plan', true],
    ['Edit', false],
    ['manage_task', false],
  ])('isPlanToolName(%s) = %s', (name, expected) => {
    expect(isPlanToolName(name)).toBe(expected);
  });

  it('WorkStepList and describeRunningStep skip plan tools', () => {
    const steps = [
      makeToolStep({ toolCallId: 'a', name: 'shell', title: '列出文件', status: 'completed' }),
      makeToolStep({ toolCallId: 'b', name: 'update_steps', title: 'Run update_steps', status: 'completed' }),
      makeToolStep({ toolCallId: 'c', name: 'TaskUpdate', title: 'TaskUpdate', status: 'in_progress' }),
    ];
    render(<WorkStepList steps={steps} streaming={false} />);
    expect(document.body).not.toHaveTextContent('更新计划');
    expect(document.body).not.toHaveTextContent('TaskUpdate');
    expect(describeRunningStep(steps)).toBeNull();
    expect(describeRunningStep([...steps, makeToolStep({ toolCallId: 'd', name: 'TodoWrite', status: 'in_progress' })])).toBeNull();
  });

  it('silences facts declared hidden without checking the body', () => {
    const ctx = { decidedProposalSeqs: new Set<number>(), escalationGateSeqs: new Set<number>() };
    const ev: BoardEvent = makeBoardEvent({
      taskId: TASK,
      seq: 3,
      kind: 'system',
      body: '',
      payload: { type: 'delivery_verification_started' },
      createdAt: 1,
    });
    expect(isSilentTimelineEvent(ev, ctx)).toBe(true);
    expect(isSilentTimelineEvent(makeBoardEvent({ ...ev, payload: { type: 'other' } }), ctx)).toBe(false);
  });
});
