import { boardFeedEvent } from '../../../../../packages/kernel/src/util/turn-message';
import { describe, expect, it } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { BoardRecord, FieldRecord, FieldRecordId, ModelRef, Seat, SeatId, TaskId, TaskSnapshot } from '@swarmide/shared';
import { createKernelTestHarness, createTempGitRepo, wrapKernelClient, type KernelTestHarness } from '../test/kernelTestHarness';
import { RightPanel } from './RightPanel';
import { App } from '../App';
import { partitionMemberSeats, summarizeWrapUp, wrapUpTotal } from './taskWrapUp';
import {
  SelectTaskButtons,
  makeBoardEvent,
  makeFieldRecord,
  makeSeat,
  makeStaffingRow,
  openRightPanel,
  renderWithSwarm,
} from '../test/componentTestHelpers';

const LEAD_MODEL: ModelRef = { backend: 'claude-code', modelId: 'claude-sonnet-4-6', effort: null };
const TASK = 'tsk_wrap' as TaskId;
const T0 = 1_000_000;

const ev = (seq: number, partial: Partial<BoardRecord> & Pick<BoardRecord, 'kind'>) =>
  makeBoardEvent({ taskId: TASK, seq, createdAt: T0 + seq, ...partial });

const rec = (id: string, status: FieldRecord['status'], summary = `实测 ${id}`) =>
  makeFieldRecord(id, { taskId: TASK, status, summary, confirmedByUser: status === 'confirmed', createdAt: T0 });

const expPayload = (title: string, extra: Record<string, unknown> = {}) => ({
  type: 'experience_recorded', action: 'created', entryId: `exp_${title}`, projectDir: '/tmp/p', scope: 'shared', seatHandle: null,
  category: 'pitfall', title, actorSeatId: 'seat_lead', actorHandle: '主控', ...extra,
});

const autoPayload = (ids: string[], extra: Record<string, unknown> = {}) => ({
  type: 'field_record_auto_confirmed', recordIds: ids,
  records: ids.map((id) => ({ id, seatHandle: '审查', summary: `自动 ${id}`, profileKey: 'codex:gpt', effort: null, roleCategory: null })),
  undo: { method: 'fieldRecord/revoke', params: { recordIds: ids } }, ...extra,
});

const profilePayload = (status: 'pending' | 'approved' | 'rejected', key: string) => ({
  type: 'profile_update_proposal', status, profileKey: key, rationale: `${key} 稳定结论`, ops: [], diff: [], evidenceRecordIds: [],
  ...(status === 'approved' ? { appliedRev: 3 } : {}),
});

async function setupRosterPair(h: KernelTestHarness, handles: string[]) {
  const repo = createTempGitRepo({ 'README.md': '# demo\n' });
  const spawn = async (title: string) => (await h.client.call('task/create', { title, projectDir: repo.repoDir, lead: LEAD_MODEL, permission: 'auto_edit' })).task;
  const source = await spawn('来源任务');
  const current = await spawn('当前任务');
  const proposalSeq = await h.proposeStaffing(source.id, '组建团队', handles.map((handle) => makeStaffingRow(handle)));
  await h.client.call('staffing/decide', { taskId: source.id, proposalSeq, decision: 'approve' });
  return { repo, source, current };
}

describe('summarizeWrapUp', () => {
  it('counts live experiences, kernel-confirmed records of this task and applied profile updates', () => {
    const events = [
      ev(1, { kind: 'system', payload: expPayload('A') }),
      ev(2, { kind: 'system', payload: expPayload('B', { undone: true }) }),
      ev(3, { kind: 'system', payload: autoPayload(['r1', 'r2']) }),
      ev(5, { kind: 'gate', payload: { type: 'field_record_batch', status: 'resolved', records: [rec('r2', 'confirmed'), rec('r4', 'confirmed')] } }),
      ev(7, { kind: 'gate', payload: profilePayload('approved', 'codex:gpt') }),
      ev(8, { kind: 'gate', payload: profilePayload('pending', 'claude:opus') }),
      ev(9, { kind: 'gate', payload: profilePayload('rejected', 'agy:neon') }),
      ev(10, { kind: 'system', body: '普通提示' }),
    ];
    const confirmed = [rec('r2', 'confirmed'), rec('r4', 'confirmed'), rec('r9', 'confirmed'), { ...rec('other', 'confirmed'), taskId: 'tsk_other' as TaskId }];
    const r = summarizeWrapUp(events, confirmed, TASK);
    expect(r.experiences.map((i) => i.seq)).toEqual([1]);
    expect(r.experiences[0]!.text).toBe('新增「A」');
    expect(r.records.map((i) => [i.key, i.seq])).toEqual([['rec-r2', 5], ['rec-r4', 5], ['rec-r9', null]]);
    expect(r.profiles).toEqual([{ key: 'prof-7', seq: 7, text: 'codex:gpt r3：codex:gpt 稳定结论' }]);
    expect(wrapUpTotal(r)).toBe(5);
    expect(wrapUpTotal(summarizeWrapUp([ev(1, { kind: 'system', body: 'x' })], [], TASK))).toBe(0);
  });
});

describe('partitionMemberSeats', () => {
  const seat = (id: string, partial: Partial<Seat> = {}) => makeSeat({ id: id as SeatId, taskId: TASK, handle: id, model: LEAD_MODEL, permission: 'read_only', access: 'read', createdAt: T0, ...partial });

  it('uses the kernel idleRosterSeatIds as the only idle source and drops seats that left or started working since', () => {
    const seats = [
      seat('lead', { role: 'lead' }), seat('idle1'), seat('idle2'),
      seat('nowRunning', { runtime: 'running' }), seat('gone', { lifecycle: 'dismissed' }), seat('worked'),
    ];
    const snapshot = { seats, idleRosterSeatIds: ['idle1', 'idle2', 'nowRunning', 'gone', 'lead'] } as unknown as TaskSnapshot;
    const { active, idle } = partitionMemberSeats(snapshot);
    expect(idle.map((s) => s.id)).toEqual(['idle1', 'idle2']);
    expect(active.map((s) => s.id)).toEqual(['nowRunning', 'worked']);
    expect(partitionMemberSeats({ seats } as unknown as TaskSnapshot).idle).toEqual([]);
  });
});

describe('RightPanel: wrap-up receipt and idle history seats', () => {
  it('in the real App: tracks partial revokes live and jumps into the chat timeline', async () => {
    const h = createKernelTestHarness({ withTempDir: true });
    const created = await h.client.call('task/create', { title: '收尾回执', projectDir: h.tempDir, lead: LEAD_MODEL, permission: 'full_access' });
    const taskId = created.task.id;
    const leadId = created.task.leadSeatId;
    await h.proposeStaffing(taskId, '需要协作成员', [makeStaffingRow('后端开发'), makeStaffingRow('方案设计')]);
    for (const handle of ['后端开发', '方案设计']) {
      await h.orch.handleMcpTool({ taskId, seatId: h.store.tasks.seatByHandle(taskId, handle)!.id, role: 'member' }, 'report_done', { summary: `${handle}完成` });
    }
    const sub = await h.orch.handleMcpTool({ taskId, seatId: leadId, role: 'lead' }, 'submit_field_records', {
      records: [{ seatHandle: '后端开发', summary: '实现稳健' }, { seatHandle: '方案设计', summary: '方案清晰' }],
    }) as { records: Array<{ id: FieldRecordId }> };
    const expEv = h.store.board.appendEvent({ taskId, kind: 'system', from: { kind: 'kernel' }, body: '经验', createdAt: Date.now(), payload: { ...expPayload('收尾经验'), actorSeatId: leadId } });

    const user = userEvent.setup();
    render(<App injectedClient={h.client} />);
    await openRightPanel(user);

    const toggle = await screen.findByTestId('wrap-up-receipt-toggle');
    await waitFor(() => expect(toggle).toHaveTextContent('本任务收尾经验 1 · 实测 2 · 简历 0'));
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await user.click(toggle);
    const details = screen.getByTestId('wrap-up-receipt-details');
    expect(within(details).getByTestId('wrap-up-group-records')).toHaveTextContent('@后端开发 实现稳健');

    await act(async () => { await h.client.call('fieldRecord/revoke', { recordIds: [sub.records[0]!.id] }); });
    await waitFor(() => expect(toggle).toHaveTextContent('实测 1'));
    expect(within(details).getByTestId('wrap-up-group-records')).not.toHaveTextContent('实现稳健');
    expect(within(details).getByTestId('wrap-up-group-records')).toHaveTextContent('@方案设计 方案清晰');

    expect(screen.getByRole('tab', { name: '对话' })).toHaveAttribute('aria-selected', 'true');
    await user.click(within(details).getByTestId(`wrap-up-jump-exp-${expEv.seq}`));
    expect(screen.getByRole('tab', { name: '对话' })).toHaveAttribute('aria-selected', 'true');
    await waitFor(() => expect(document.getElementById(`board-seq-${expEv.seq}`)?.className).toContain('seq-highlight'));
    expect(screen.getByTestId('experience-recorded-row')).toBe(document.getElementById(`board-seq-${expEv.seq}`));
  });

  it('hides the receipt and shows empty member state when the task has no wrap-up records or participating members', async () => {
    const h = createKernelTestHarness();
    await h.orch.createTask({ title: '空任务', projectDir: null, lead: LEAD_MODEL, permission: 'auto_edit' });
    renderWithSwarm(h.client, <RightPanel />);
    await screen.findByText(/上下文/);
    expect(screen.queryByTestId('wrap-up-receipt')).not.toBeInTheDocument();
    expect(screen.getByText('本任务成员 (0)')).toBeInTheDocument();
    expect(screen.getByTestId('right-panel-empty-members')).toHaveTextContent('目前没有成员参与任务');
    expect(screen.queryByTestId('idle-seats-toggle')).not.toBeInTheDocument();
  });

  it('two tasks in one Git workspace: folds synced roster copies, clears only this task and shows kernel skip reasons', async () => {
    const h = createKernelTestHarness();
    const { repo, source, current } = await setupRosterPair(h, ['闲置甲', '被引用', '来源干活']);
    const sourceWorker = h.store.tasks.seatByHandle(source.id, '来源干活')!;
    await h.orch.handleMcpTool({ taskId: source.id, seatId: sourceWorker.id, role: 'member' }, 'report_done', { summary: '来源任务里干过活' });
    const copyIds = Object.fromEntries(['闲置甲', '被引用', '来源干活'].map((handle) => [handle, h.store.tasks.seatByHandle(current.id, handle)!.id]));
    const copyId = (handle: string) => copyIds[handle]!;
    const rosterBefore = h.store.tasks.workspaceMembers(repo.repoDir);
    expect(rosterBefore.map((m) => m.handle).sort()).toEqual(['来源干活', '被引用', '闲置甲'].sort());

    const { client, calls } = wrapKernelClient(h.client);
    const user = userEvent.setup();
    renderWithSwarm(client, <><SelectTaskButtons /><RightPanel /></>);

    await user.click(await screen.findByTestId(`select-task-${source.id}`));
    await screen.findByText('本任务成员 (3)');
    expect(screen.queryByTestId('idle-seats-toggle')).not.toBeInTheDocument();

    await user.click(screen.getByTestId(`select-task-${current.id}`));
    expect(await screen.findByText('本任务成员 (0)')).toBeInTheDocument();
    expect(screen.getByTestId('right-panel-empty-members')).toHaveTextContent('目前没有成员参与任务');
    const toggle = await screen.findByTestId('idle-seats-toggle');
    expect(toggle).toHaveTextContent('闲置历史成员 (3)');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('idle-seats-list')).not.toBeInTheDocument();
    await user.click(toggle);
    expect(within(screen.getByTestId('idle-seats-list')).getByText('闲置甲')).toBeInTheDocument();

    h.store.board.appendEvent({ taskId: current.id, kind: 'system', from: { kind: 'kernel' }, body: '引用岗位', payload: { type: 'request_staff', reason: '引用岗位', suggestedRole: null, owner: copyId('被引用') }, createdAt: Date.now() });

    await user.click(screen.getByTestId('idle-seats-clear'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('仅从当前任务移除，不影响花名册及其他任务');
    await user.click(within(dialog).getByTestId('idle-seats-confirm'));

    const skipped = await screen.findByTestId('idle-seats-skipped');
    expect(skipped).toHaveTextContent('已移除 2 个，1 个未移除');
    expect(within(skipped).getByTestId(`idle-seat-skipped-${copyId('被引用')}`)).toHaveTextContent(/@被引用：(岗位|成员)已参与任务看板/);

    const clearCalls = calls.filter((c) => c.method === 'seat/clearIdleRoster');
    expect(clearCalls).toHaveLength(1);
    expect(calls.some((c) => c.method === 'seat/dismiss')).toBe(false);
    expect(new Set((clearCalls[0]!.params as { seatIds: string[] }).seatIds)).toEqual(new Set(['闲置甲', '被引用', '来源干活'].map(copyId)));

    expect(h.store.tasks.getSeat(current.id, copyId('闲置甲'))?.lifecycle).toBe('dismissed');
    expect(h.store.tasks.getSeat(current.id, copyId('被引用'))?.lifecycle).toBe('active');
    for (const handle of ['闲置甲', '被引用', '来源干活']) expect(h.store.tasks.seatByHandle(source.id, handle)?.lifecycle).toBe('active');
    expect(h.store.tasks.workspaceMembers(repo.repoDir)).toEqual(rosterBefore);
    expect(h.store.tasks.getSeat(current.id, current.leadSeatId)?.lifecycle).toBe('active');
  });

  it('shows an inline error when the clear RPC itself fails', async () => {
    const h = createKernelTestHarness();
    const { current } = await setupRosterPair(h, ['闲置丙']);
    const { client } = wrapKernelClient(h.client, async (m, _p, fb) => {
      if (m === 'seat/clearIdleRoster') throw new Error('内核繁忙');
      return fb();
    });
    const user = userEvent.setup();
    renderWithSwarm(client, <><SelectTaskButtons /><RightPanel /></>);
    await user.click(await screen.findByTestId(`select-task-${current.id}`));
    await user.click(await screen.findByTestId('idle-seats-clear'));
    await user.click(await screen.findByTestId('idle-seats-confirm'));
    expect(await screen.findByTestId('idle-seats-error')).toHaveTextContent('清理失败：内核繁忙');
    expect(h.store.tasks.seatByHandle(current.id, '闲置丙')?.lifecycle).toBe('active');
    expect(screen.getByTestId('idle-seats-toggle')).toHaveTextContent('闲置历史成员 (1)');
  });

  it('in the real App: live roster sync into the open task folds the new copy, and later participation moves it back', async () => {
    const h = createKernelTestHarness();
    const repo = createTempGitRepo({ 'README.md': '# demo\n' });
    const spawn = async (title: string) => (await h.client.call('task/create', { title, projectDir: repo.repoDir, lead: LEAD_MODEL, permission: 'auto_edit' })).task;
    const opened = await spawn('已打开任务');
    const other = await spawn('另一个任务');

    const user = userEvent.setup();
    render(<App injectedClient={h.client} />);
    await user.click(await screen.findByText('已打开任务'));
    await openRightPanel(user);
    await screen.findByText('环境');
    expect(screen.queryByTestId('idle-seats-toggle')).not.toBeInTheDocument();

    await act(async () => {
      const seq = await h.proposeStaffing(other.id, '补充人手', [makeStaffingRow('同步副本')]);
      await h.client.call('staffing/decide', { taskId: other.id, proposalSeq: seq, decision: 'approve' });
    });
    const toggle = await screen.findByTestId('idle-seats-toggle');
    await waitFor(() => expect(toggle).toHaveTextContent('闲置历史成员 (1)'));
    expect(screen.getByText('本任务成员 (0)')).toBeInTheDocument();
    expect(screen.getByTestId('right-panel-empty-members')).toHaveTextContent('目前没有成员参与任务');

    await act(async () => {
      await h.orch.handleMcpTool({ taskId: opened.id, seatId: opened.leadSeatId, role: 'lead' }, 'board_post', { text: '请准备接手', to: ['同步副本'] });
    });
    await waitFor(() => expect(screen.queryByTestId('idle-seats-toggle')).not.toBeInTheDocument());
    expect(screen.getByText('本任务成员 (1)')).toBeInTheDocument();
    expect(screen.queryByTestId('right-panel-empty-members')).not.toBeInTheDocument();
  });

  it('in the real App: a receipt jump from a focused member conversation clears the focus and highlights the target', async () => {
    const h = createKernelTestHarness({ withTempDir: true });
    const created = await h.client.call('task/create', { title: '聚焦跳转', projectDir: h.tempDir, lead: LEAD_MODEL, permission: 'auto_edit' });
    const taskId = created.task.id;
    const leadId = created.task.leadSeatId;
    const seq = await h.proposeStaffing(taskId, '需要协作', [makeStaffingRow('协作成员')]);
    await h.client.call('staffing/decide', { taskId, proposalSeq: seq, decision: 'approve' });
    const member = h.store.tasks.seatByHandle(taskId, '协作成员')!;
    await h.orch.handleMcpTool({ taskId, seatId: member.id, role: 'member' }, 'report_done', { summary: '完成调研' });
    const expEv = h.store.board.appendEvent({ taskId, kind: 'system', from: { kind: 'kernel' }, body: '经验', createdAt: Date.now(), payload: { ...expPayload('主控公共经验'), actorSeatId: leadId } });

    const user = userEvent.setup();
    render(<App injectedClient={h.client} />);
    await openRightPanel(user);

    const aside = (await screen.findByText('本任务成员 (1)')).closest('aside')!;
    await user.click(within(aside).getByRole('button', { name: /协作成员/, pressed: false }));
    expect(await screen.findByTestId('focus-seat-header')).toHaveTextContent('@协作成员');
    expect(document.getElementById(`board-seq-${expEv.seq}`)).toBeNull();

    await user.click(await screen.findByTestId('wrap-up-receipt-toggle'));
    await user.click(within(screen.getByTestId('wrap-up-receipt-details')).getByTestId(`wrap-up-jump-exp-${expEv.seq}`));
    await waitFor(() => expect(document.getElementById(`board-seq-${expEv.seq}`)?.className).toContain('seq-highlight'));
    expect(screen.queryByTestId('focus-seat-header')).not.toBeInTheDocument();
  });

  it('does not trigger task/get refresh when agent_message payload mentions idle roster seat IDs', async () => {
    const h = createKernelTestHarness();
    const { current } = await setupRosterPair(h, ['闲置甲', '闲置乙']);
    const idleA = h.store.tasks.seatByHandle(current.id, '闲置甲')!.id;
    const idleB = h.store.tasks.seatByHandle(current.id, '闲置乙')!.id;

    const { client, emit, calls } = wrapKernelClient(h.client);
    const user = userEvent.setup();
    renderWithSwarm(client, <><SelectTaskButtons /><RightPanel /></>);

    await user.click(await screen.findByTestId(`select-task-${current.id}`));
    expect(await screen.findByTestId('idle-seats-toggle')).toHaveTextContent('闲置历史成员 (2)');
    expect(screen.getByTestId('right-panel-empty-members')).toHaveTextContent('目前没有成员参与任务');

    const taskGetCountBefore = calls.filter((c) => c.method === 'task/get').length;

    const event = h.store.board.appendEvent({
      taskId: current.id,
      kind: 'agent_message',
      from: { kind: 'seat', seatId: current.leadSeatId },
      body: '已检查资源状态',
      payload: { steps: [{ kind: 'tool_call', name: 'check_resources', output: JSON.stringify({ seats: [idleA, idleB] }) }] },
      createdAt: Date.now(),
    });
    emit('board/appended', { event: boardFeedEvent(event) });

    await new Promise((r) => setTimeout(r, 220));
    expect(calls.filter((c) => c.method === 'task/get').length).toBe(taskGetCountBefore);
    expect(screen.getByTestId('idle-seats-toggle')).toHaveTextContent('闲置历史成员 (2)');
    expect(screen.getByTestId('right-panel-empty-members')).toHaveTextContent('目前没有成员参与任务');
  });

  it('refreshes idle roster when a mid-turn native steer user_message structurally mentions an idle member', async () => {
    const h = createKernelTestHarness();
    const { current } = await setupRosterPair(h, ['审查', '设计']);
    const reviewId = h.store.tasks.seatByHandle(current.id, '审查')!.id;

    const { client, calls } = wrapKernelClient(h.client);
    const user = userEvent.setup();
    renderWithSwarm(client, <><SelectTaskButtons /><RightPanel /></>);

    await user.click(await screen.findByTestId(`select-task-${current.id}`));
    expect(await screen.findByTestId('idle-seats-toggle')).toHaveTextContent('闲置历史成员 (2)');
    expect(screen.getByTestId('right-panel-empty-members')).toHaveTextContent('目前没有成员参与任务');
    const taskGetBefore = calls.filter((c) => c.method === 'task/get').length;

    await act(async () => {
      await h.client.call('composer/send', {
        taskId: current.id,
        clientMessageId: 'turn-initial',
        text: '先开始分析当前问题',
        mentions: [],
        focusSeatId: null,
        attachments: [],
      });
    });
    await waitFor(() => expect(h.claude.sent.some((s) => s.input.text.includes('先开始分析当前问题'))).toBe(true));

    await act(async () => {
      await h.client.call('composer/send', {
        taskId: current.id,
        clientMessageId: 'turn-steer-mention',
        text: '请参考 @审查 的建议',
        mentions: [{ seatId: reviewId, handle: '审查', start: 4, end: 7 }],
        focusSeatId: null,
        attachments: [],
      });
    });
    await waitFor(() => expect(h.claude.steered.some((s) => s.input.text.includes('@审查'))).toBe(true));

    await waitFor(() => expect(screen.getByText('本任务成员 (1)')).toBeInTheDocument());
    expect(screen.queryByTestId('right-panel-empty-members')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /审查/, pressed: false })).toBeInTheDocument();
    expect(screen.getByTestId('idle-seats-toggle')).toHaveTextContent('闲置历史成员 (1)');
    expect(calls.filter((c) => c.method === 'task/get').length).toBe(taskGetBefore);
  });
});
