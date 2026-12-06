import { describe, expect, it } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {
  BoardEvent, BoardSeq, EngineSession, FieldRecord, FieldRecordId, ModelRef, Seat, SeatId, StaffingRow, TaskId, TaskSnapshot,
} from '@swarmide/shared';
import { createKernelTestHarness, createTempGitRepo, wrapKernelClient } from '../test/kernelTestHarness';
import { SwarmProvider, useSwarm } from '../store/SwarmContext';
import { RightPanel } from './RightPanel';
import { App } from '../App';
import { TimelineView } from './TimelineView';
import { partitionMemberSeats, summarizeWrapUp, wrapUpTotal } from './taskWrapUp';

const LEAD_MODEL: ModelRef = { backend: 'claude-code', modelId: 'claude-sonnet-4-6', effort: null };
const TASK = 'tsk_wrap' as TaskId;
function SelectTaskButton() {
  const { tasks, selectTask } = useSwarm();
  return <>{tasks.map((t) => <button key={t.id} type="button" data-testid={`select-task-${t.id}`} onClick={() => void selectTask(t.id)}>{t.title}</button>)}</>;
}

const memberRow = (handle: string): StaffingRow => ({
  handle, charter: { responsibility: `${handle}职责`, deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
  model: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' }, permission: 'read_only', access: 'read', checks: [], candidateId: null,
});
const T0 = 1_000_000;

function ev(seq: number, partial: Partial<BoardEvent> & Pick<BoardEvent, 'kind'>): BoardEvent {
  return {
    taskId: TASK, seq: seq as BoardSeq, from: { kind: 'kernel' }, to: [], body: '', refs: [],
    fromSnapshot: null, payload: null, turnId: null, createdAt: T0 + seq, ...partial,
  };
}

function record(id: string, status: FieldRecord['status'], summary = `实测 ${id}`): FieldRecord {
  return {
    id, candidateId: 'cand-x', taskId: TASK, seatHandle: '后端开发', summary, confirmedByUser: status === 'confirmed',
    createdAt: T0, status, metrics: { reviewRounds: null, blockersRaised: null, blockersUpheld: null, wallMinutes: null, outputTokens: null },
  } as unknown as FieldRecord;
}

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

describe('summarizeWrapUp', () => {
  it('counts live experiences, kernel-confirmed records of this task and applied profile updates', () => {
    const events = [
      ev(1, { kind: 'system', payload: expPayload('A') }),
      ev(2, { kind: 'system', payload: expPayload('B', { undone: true }) }),
      ev(3, { kind: 'system', payload: autoPayload(['r1', 'r2']) }),
      ev(5, { kind: 'gate', payload: { type: 'field_record_batch', status: 'resolved', records: [record('r2', 'confirmed'), record('r4', 'confirmed')] } }),
      ev(7, { kind: 'gate', payload: profilePayload('approved', 'codex:gpt') }),
      ev(8, { kind: 'gate', payload: profilePayload('pending', 'claude:opus') }),
      ev(9, { kind: 'gate', payload: profilePayload('rejected', 'agy:neon') }),
      ev(10, { kind: 'system', body: '普通提示' }),
    ];
    // r1 已被部分撤回（不在已确认列表）；r4 确认于本任务；r9 不在已加载事件里；other 属于其他任务。
    const confirmed = [record('r2', 'confirmed'), record('r4', 'confirmed'), record('r9', 'confirmed'), { ...record('other', 'confirmed'), taskId: 'tsk_other' as TaskId }];
    const r = summarizeWrapUp(events, confirmed, TASK);
    expect(r.experiences.map((i) => i.seq)).toEqual([1]);
    expect(r.experiences[0]!.text).toBe('新增「A」');
    expect(r.records.map((i) => [i.key, i.seq])).toEqual([['rec-r2', 5], ['rec-r4', 5], ['rec-r9', null]]);
    expect(r.profiles).toEqual([{ key: 'prof-7', seq: 7, text: 'codex:gpt r3：codex:gpt 稳定结论' }]);
    expect(wrapUpTotal(r)).toBe(5);
    expect(wrapUpTotal(summarizeWrapUp([ev(1, { kind: 'system', body: 'x' })], [], TASK))).toBe(0);
  });
});

function seat(id: string, partial: Partial<Seat> = {}): Seat {
  return {
    id: id as SeatId, taskId: TASK, handle: id, role: 'member', model: LEAD_MODEL, permission: 'read_only', access: 'read',
    lifecycle: 'active', runtime: 'idle', checks: [], candidateId: null, currentSessionId: null, worktree: null, lastReadSeq: null,
    statusReason: null, createdAt: T0, dismissedAt: null,
    charter: { responsibility: '', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
    ...partial,
  };
}

describe('partitionMemberSeats', () => {
  it('uses the kernel idleRosterSeatIds as the only idle source and drops seats that left or started working since', () => {
    const seats = [
      seat('lead', { role: 'lead' }),
      seat('idle1'),
      seat('idle2'),
      seat('nowRunning', { runtime: 'running' }),
      seat('gone', { lifecycle: 'dismissed' }),
      seat('worked'),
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
    await h.proposeStaffing(taskId, '需要协作成员', [memberRow('后端开发'), memberRow('方案设计')]);
    for (const handle of ['后端开发', '方案设计']) {
      const seatId = h.store.seatByHandle(taskId, handle)!.id;
      await h.orch.handleMcpTool({ taskId, seatId, role: 'member' }, 'report_done', { summary: `${handle}完成` });
    }
    const leadCtx = { taskId, seatId: leadId, role: 'lead' as const };
    const sub = await h.orch.handleMcpTool(leadCtx, 'submit_field_records', {
      records: [{ seatHandle: '后端开发', summary: '实现稳健' }, { seatHandle: '方案设计', summary: '方案清晰' }],
    }) as { records: Array<{ id: FieldRecordId }> };
    const expEv = h.store.appendEvent({ taskId, kind: 'system', from: { kind: 'kernel' }, body: '经验', createdAt: Date.now(), payload: { ...expPayload('收尾经验'), actorSeatId: leadId } });

    const user = userEvent.setup();
    render(<App injectedClient={h.client} />);
    const panelBtn = await screen.findByRole('button', { name: /右侧栏/ });
    if (panelBtn.getAttribute('aria-label') === '展开右侧栏') await user.click(panelBtn);

    const toggle = await screen.findByTestId('wrap-up-receipt-toggle');
    await waitFor(() => expect(toggle).toHaveTextContent('本任务收尾经验 1 · 实测 2 · 简历 0'));
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await user.click(toggle);
    const details = screen.getByTestId('wrap-up-receipt-details');
    expect(within(details).getByTestId('wrap-up-group-records')).toHaveTextContent('@后端开发 实现稳健');

    // 真实 RPC 只撤回其中一条：回执随内核记录状态实时变为 1 条。
    await act(async () => { await h.client.call('fieldRecord/revoke', { recordIds: [sub.records[0]!.id] }); });
    await waitFor(() => expect(toggle).toHaveTextContent('实测 1'));
    expect(within(details).getByTestId('wrap-up-group-records')).not.toHaveTextContent('实现稳健');
    expect(within(details).getByTestId('wrap-up-group-records')).toHaveTextContent('@方案设计 方案清晰');

    // 右栏只在对话页出现：从回执跳转必须留在对话时间线并高亮目标事件，而不是切到默认显示交付列的看板。
    expect(screen.getByRole('tab', { name: '对话' })).toHaveAttribute('aria-selected', 'true');
    await user.click(within(details).getByTestId(`wrap-up-jump-exp-${expEv.seq}`));
    expect(screen.getByRole('tab', { name: '对话' })).toHaveAttribute('aria-selected', 'true');
    await waitFor(() => expect(document.getElementById(`board-seq-${expEv.seq}`)?.className).toContain('seq-highlight'));
    expect(screen.getByTestId('experience-recorded-row')).toBe(document.getElementById(`board-seq-${expEv.seq}`));
  });

  it('hides the receipt when the task has no wrap-up records', async () => {
    const h = createKernelTestHarness();
    await h.orch.createTask({ title: '空任务', projectDir: null, lead: LEAD_MODEL, permission: 'auto_edit' });
    render(<SwarmProvider injectedClient={h.client}><RightPanel /></SwarmProvider>);
    await screen.findByText(/上下文/);
    expect(screen.queryByTestId('wrap-up-receipt')).not.toBeInTheDocument();
  });

  it('two tasks in one Git workspace: folds synced roster copies, clears only this task and shows kernel skip reasons', async () => {
    const h = createKernelTestHarness();
    const repo = createTempGitRepo({ 'README.md': '# demo\n' });
    const spawn = async (title: string) => (await h.client.call('task/create', { title, projectDir: repo.repoDir, lead: LEAD_MODEL, permission: 'auto_edit' })).task;
    const source = await spawn('来源任务');
    const current = await spawn('当前任务');
    const proposalSeq = await h.proposeStaffing(source.id, '组建团队', [memberRow('闲置甲'), memberRow('被引用'), memberRow('来源干活')]);
    await h.client.call('staffing/decide', { taskId: source.id, proposalSeq, decision: 'approve' });
    const sourceWorker = h.store.seatByHandle(source.id, '来源干活')!;
    await h.orch.handleMcpTool({ taskId: source.id, seatId: sourceWorker.id, role: 'member' }, 'report_done', { summary: '来源任务里干过活' });
    const copyIds = Object.fromEntries(['闲置甲', '被引用', '来源干活'].map((handle) => [handle, h.store.seatByHandle(current.id, handle)!.id]));
    const copy = (handle: string) => ({ id: copyIds[handle]! as SeatId });
    const rosterBefore = h.store.workspaceMembers(repo.repoDir);
    expect(rosterBefore.map((m) => m.handle).sort()).toEqual(['来源干活', '被引用', '闲置甲'].sort());

    const { client, calls } = wrapKernelClient(h.client);
    const user = userEvent.setup();
    render(<SwarmProvider injectedClient={client}><SelectTaskButton /><RightPanel /></SwarmProvider>);

    // 来源任务：本任务招聘的岗位都不是闲置历史岗位。
    await user.click(await screen.findByTestId(`select-task-${source.id}`));
    await screen.findByText('本任务职位 (3)');
    expect(screen.queryByTestId('idle-seats-toggle')).not.toBeInTheDocument();

    // 当前任务：同步进来的花名册副本全部默认折叠为闲置历史岗位。
    await user.click(screen.getByTestId(`select-task-${current.id}`));
    const toggle = await screen.findByTestId('idle-seats-toggle');
    expect(toggle).toHaveTextContent('闲置历史岗位 (3)');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('idle-seats-list')).not.toBeInTheDocument();
    await user.click(toggle);
    expect(within(screen.getByTestId('idle-seats-list')).getByText('闲置甲')).toBeInTheDocument();

    // 界面展示之后，其中一个副本被看板引用：内核在移除前复核并跳过它。
    h.store.appendEvent({ taskId: current.id, kind: 'system', from: { kind: 'kernel' }, body: '引用岗位', payload: { owner: copy('被引用').id }, createdAt: Date.now() });

    await user.click(screen.getByTestId('idle-seats-clear'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('仅从当前任务移除，不影响花名册及其他任务');
    await user.click(within(dialog).getByTestId('idle-seats-confirm'));

    const skipped = await screen.findByTestId('idle-seats-skipped');
    expect(skipped).toHaveTextContent('已移除 2 个，1 个未移除');
    expect(within(skipped).getByTestId(`idle-seat-skipped-${copy('被引用').id}`)).toHaveTextContent('@被引用：岗位已参与任务看板');

    const clearCalls = calls.filter((c) => c.method === 'seat/clearIdleRoster');
    expect(clearCalls).toHaveLength(1);
    expect(calls.some((c) => c.method === 'seat/dismiss')).toBe(false);
    expect(new Set((clearCalls[0]!.params as { seatIds: string[] }).seatIds)).toEqual(new Set([copy('闲置甲').id, copy('被引用').id, copy('来源干活').id]));

    expect(h.store.getSeat(current.id, copy('闲置甲').id)?.lifecycle).toBe('dismissed');
    expect(h.store.getSeat(current.id, copy('被引用').id)?.lifecycle).toBe('active');
    for (const handle of ['闲置甲', '被引用', '来源干活']) expect(h.store.seatByHandle(source.id, handle)?.lifecycle).toBe('active');
    expect(h.store.workspaceMembers(repo.repoDir)).toEqual(rosterBefore);
    expect(h.store.getSeat(current.id, current.leadSeatId)?.lifecycle).toBe('active');
  });

  it('shows an inline error when the clear RPC itself fails', async () => {
    const h = createKernelTestHarness();
    const repo = createTempGitRepo({ 'README.md': '# demo\n' });
    const spawn = async (title: string) => (await h.client.call('task/create', { title, projectDir: repo.repoDir, lead: LEAD_MODEL, permission: 'auto_edit' })).task;
    const source = await spawn('来源任务');
    const current = await spawn('当前任务');
    const proposalSeq = await h.proposeStaffing(source.id, '组建团队', [memberRow('闲置丙')]);
    await h.client.call('staffing/decide', { taskId: source.id, proposalSeq, decision: 'approve' });

    const { client } = wrapKernelClient(h.client, async (m, _p, fb) => {
      if (m === 'seat/clearIdleRoster') throw new Error('内核繁忙');
      return fb();
    });
    const user = userEvent.setup();
    render(<SwarmProvider injectedClient={client}><SelectTaskButton /><RightPanel /></SwarmProvider>);
    await user.click(await screen.findByTestId(`select-task-${current.id}`));
    await user.click(await screen.findByTestId('idle-seats-clear'));
    await user.click(await screen.findByTestId('idle-seats-confirm'));
    expect(await screen.findByTestId('idle-seats-error')).toHaveTextContent('清理失败：内核繁忙');
    expect(h.store.seatByHandle(current.id, '闲置丙')?.lifecycle).toBe('active');
    expect(screen.getByTestId('idle-seats-toggle')).toHaveTextContent('闲置历史岗位 (1)');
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
    const panelBtn = await screen.findByRole('button', { name: /右侧栏/ });
    if (panelBtn.getAttribute('aria-label') === '展开右侧栏') await user.click(panelBtn);
    await screen.findByText('环境');
    expect(screen.queryByTestId('idle-seats-toggle')).not.toBeInTheDocument();

    // 已打开任务保持在前台时，另一任务招聘新岗位：内核实时把花名册副本同步进来，应直接进入闲置历史岗位。
    await act(async () => {
      const seq = await h.proposeStaffing(other.id, '补充人手', [memberRow('同步副本')]);
      await h.client.call('staffing/decide', { taskId: other.id, proposalSeq: seq, decision: 'approve' });
    });
    const toggle = await screen.findByTestId('idle-seats-toggle');
    await waitFor(() => expect(toggle).toHaveTextContent('闲置历史岗位 (1)'));
    expect(screen.queryByText('本任务职位 (1)')).not.toBeInTheDocument();

    // 之后主控在本任务给它发消息：参与状态变化，名单随之失效，岗位回到本任务职位。
    await act(async () => {
      await h.orch.handleMcpTool({ taskId: opened.id, seatId: opened.leadSeatId, role: 'lead' }, 'board_post', { text: '请准备接手', to: ['同步副本'] });
    });
    await waitFor(() => expect(screen.queryByTestId('idle-seats-toggle')).not.toBeInTheDocument());
    expect(screen.getByText('本任务职位 (1)')).toBeInTheDocument();
  });

  it('in the real App: a receipt jump from a focused member conversation clears the focus and highlights the target', async () => {
    const h = createKernelTestHarness({ withTempDir: true });
    const created = await h.client.call('task/create', { title: '聚焦跳转', projectDir: h.tempDir, lead: LEAD_MODEL, permission: 'auto_edit' });
    const taskId = created.task.id;
    const leadId = created.task.leadSeatId;
    const seq = await h.proposeStaffing(taskId, '需要协作', [memberRow('协作成员')]);
    await h.client.call('staffing/decide', { taskId, proposalSeq: seq, decision: 'approve' });
    const member = h.store.seatByHandle(taskId, '协作成员')!;
    await h.orch.handleMcpTool({ taskId, seatId: member.id, role: 'member' }, 'report_done', { summary: '完成调研' });
    const expEv = h.store.appendEvent({ taskId, kind: 'system', from: { kind: 'kernel' }, body: '经验', createdAt: Date.now(), payload: { ...expPayload('主控公共经验'), actorSeatId: leadId } });

    const user = userEvent.setup();
    render(<App injectedClient={h.client} />);
    const panelBtn = await screen.findByRole('button', { name: /右侧栏/ });
    if (panelBtn.getAttribute('aria-label') === '展开右侧栏') await user.click(panelBtn);

    // 在右栏点成员进入聚焦对话：主控的公共经验不在该成员的视图里。
    const aside = (await screen.findByText('本任务职位 (1)')).closest('aside')!;
    await user.click(within(aside).getByRole('button', { name: /协作成员/, pressed: false }));
    expect(await screen.findByTestId('focus-seat-header')).toHaveTextContent('@协作成员');
    expect(document.getElementById(`board-seq-${expEv.seq}`)).toBeNull();

    await user.click(await screen.findByTestId('wrap-up-receipt-toggle'));
    await user.click(within(screen.getByTestId('wrap-up-receipt-details')).getByTestId(`wrap-up-jump-exp-${expEv.seq}`));
    await waitFor(() => expect(document.getElementById(`board-seq-${expEv.seq}`)?.className).toContain('seq-highlight'));
    expect(screen.queryByTestId('focus-seat-header')).not.toBeInTheDocument();
  });
});
