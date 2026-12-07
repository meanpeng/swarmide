/** 成员治理承接：roster_change 审批卡（批准/拒绝/失效/跨分页）、seat_revised 审计记录、临时成员标签与脑暴 UI 下线回归。 */
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { parseGatePayload, type BoardSeq, type RosterChangeGatePayload, type TaskId } from '@swarmide/shared';
import { bootStandardApp, fillSystemEvents, leadActor, makeCharter, makeStaffingRow, openRightPanel } from '../test/componentTestHelpers';
import type { KernelTestHarness } from '../test/kernelTestHarness';
import { expandActionDock } from './actionDockTestUtils';
import { SWARM_TOOL_LABELS, isEventBackedSwarmStep } from './timeline/toolMeta';

beforeEach(() => { cleanup(); window.localStorage.clear(); window.sessionStorage.clear(); });

async function proposeRosterChange(h: KernelTestHarness, taskId: TaskId, leadId: Parameters<typeof leadActor>[1]): Promise<BoardSeq> {
  await h.orch.handleMcpTool(leadActor(taskId, leadId), 'revise_roster', {
    rationale: '设计师职责与 **后端边界** 重叠，收窄范围',
    changes: [{ seat: '前端设计师', patch: { charter: { responsibility: '只负责卡片视觉与动效曲线', forbidden: ['src/server/**'] } } }],
  });
  const gate = h.store.board.pendingGates(taskId, ['roster_change']).at(-1);
  expect(gate).toBeTruthy();
  return gate!.seq as BoardSeq;
}

const gatePayload = (h: KernelTestHarness, taskId: TaskId, seq: BoardSeq) =>
  parseGatePayload(h.store.board.getEvent(taskId, seq)?.payload) as RosterChangeGatePayload;

describe('roster_change approval card', () => {
  it('renders in the dock with rationale and per-member summary, approves via seat/decideRosterChange and leaves a seat_revised audit row', async () => {
    const { h, seed, calls } = await bootStandardApp({ withoutPendingItems: true });
    const seq = await proposeRosterChange(h, seed.taskUiId, seed.leadId);

    const dock = await screen.findByTestId('composer-action-dock');
    await waitFor(() => expect(within(dock).getByTestId('action-dock-top-title')).toHaveTextContent('成员变更提议：@前端设计师'));
    await expandActionDock();
    const card = await within(dock).findByTestId(`roster-change-card-${seq}`);
    expect(card).toHaveTextContent('成员变更审批');
    expect(card.querySelector('strong')).toHaveTextContent('后端边界');
    const item = within(card).getByTestId('roster-change-item-前端设计师');
    expect(item).toHaveTextContent('修订');
    expect(item).toHaveTextContent('花名册');
    expect(within(item).queryByTestId('ephemeral-tag')).not.toBeInTheDocument();

    fireEvent.click(within(card).getByRole('button', { name: /批准/ }));
    await waitFor(() => expect(calls.filter((c) => c.method === 'seat/decideRosterChange')).toHaveLength(1));
    expect(calls.find((c) => c.method === 'seat/decideRosterChange')?.params).toMatchObject({ taskId: seed.taskUiId, gateSeq: seq, decision: 'approve' });
    await waitFor(() => expect(screen.queryByTestId(`roster-change-card-${seq}`)).not.toBeInTheDocument());

    expect(gatePayload(h, seed.taskUiId, seq).status).toBe('approved');
    expect(h.store.tasks.seatByHandle(seed.taskUiId, '前端设计师')?.charter.responsibility).toBe('只负责卡片视觉与动效曲线');
    const audit = await screen.findByTestId('seat-revised-row');
    expect(audit).toHaveTextContent('成员变更已生效');
    expect(audit).toHaveTextContent('@前端设计师');
    expect(await screen.findByTestId(`roster-change-receipt-${seq}`)).toHaveTextContent('已批准成员变更');
    fireEvent.click(within(audit).getByRole('button'));
    expect(audit).toHaveTextContent('修订');
  });

  it('rejecting leaves only a 已拒绝 receipt and no audit row', async () => {
    const { h, seed, calls } = await bootStandardApp({ withoutPendingItems: true });
    const seq = await proposeRosterChange(h, seed.taskUiId, seed.leadId);
    await expandActionDock();
    const card = await screen.findByTestId(`roster-change-card-${seq}`);
    fireEvent.click(within(card).getByRole('button', { name: /拒绝/ }));
    await waitFor(() => expect(calls.find((c) => c.method === 'seat/decideRosterChange')?.params).toMatchObject({ decision: 'reject' }));
    await waitFor(() => expect(screen.queryByTestId(`roster-change-card-${seq}`)).not.toBeInTheDocument());
    expect(gatePayload(h, seed.taskUiId, seq).status).toBe('rejected');
    expect(await screen.findByTestId(`roster-change-receipt-${seq}`)).toHaveTextContent('已拒绝成员变更');
    expect(screen.queryByTestId('seat-revised-row')).not.toBeInTheDocument();
    expect(h.store.tasks.seatByHandle(seed.taskUiId, '前端设计师')?.charter.responsibility).toBe('打磨卡片阴影、留白比例与微交互弹簧曲线');
  });

  it('approving after the member drifted is superseded by the kernel CAS check and the card becomes 已失效', async () => {
    const { h, seed } = await bootStandardApp({ withoutPendingItems: true });
    const seq = await proposeRosterChange(h, seed.taskUiId, seed.leadId);
    await expandActionDock();
    const card = await screen.findByTestId(`roster-change-card-${seq}`);
    h.store.tasks.updateSeat(seed.taskUiId, seed.designerId, { charter: makeCharter('被别处改过的职责') });

    fireEvent.click(within(card).getByRole('button', { name: /批准/ }));
    await waitFor(() => expect(gatePayload(h, seed.taskUiId, seq).status).toBe('superseded'));
    await waitFor(() => expect(screen.queryByTestId(`roster-change-card-${seq}`)).not.toBeInTheDocument());
    expect(await screen.findByTestId(`roster-change-receipt-${seq}`)).toHaveTextContent('成员变更提议已失效');
    expect(screen.queryByTestId('seat-revised-row')).not.toBeInTheDocument();
    expect(h.store.tasks.seatByHandle(seed.taskUiId, '前端设计师')?.charter.responsibility).toBe('被别处改过的职责');
  });

  it('stays in the dock from the snapshot after the gate is paged out of the latest 200 board events', async () => {
    const { h, seed, emit } = await bootStandardApp({ withoutPendingItems: true });
    const seq = await proposeRosterChange(h, seed.taskUiId, seed.leadId);
    fillSystemEvents(h, seed.taskUiId, 230, emit);
    fireEvent.click(screen.getByTestId(`sidebar-task-${seed.taskSoloId}`));
    await waitFor(() => expect(screen.queryByTestId(`roster-change-card-${seq}`)).not.toBeInTheDocument());
    fireEvent.click(screen.getByTestId(`sidebar-task-${seed.taskUiId}`));
    const page = await h.client.call('task/get', { taskId: seed.taskUiId });
    expect(page.attention.some((g) => g.source === 'gate' && g.id === seq && g.detail.type === 'roster_change')).toBe(true);
    const latest = await h.client.call('board/page', { taskId: seed.taskUiId, limit: 200 });
    expect(latest.some((e) => e.seq === seq)).toBe(false);
    await expandActionDock();
    const card = await screen.findByTestId(`roster-change-card-${seq}`);
    expect(card).toHaveTextContent('成员变更审批');
    fireEvent.click(within(card).getByRole('button', { name: /批准/ }));
    await waitFor(() => expect(gatePayload(h, seed.taskUiId, seq).status).toBe('approved'));
    await waitFor(() => expect(screen.queryByTestId(`roster-change-card-${seq}`)).not.toBeInTheDocument());
    expect(typeof gatePayload(h, seed.taskUiId, seq).receiptSeq).toBe('number');
  });

  it('when another client decides first, the RPC conflict triggers a snapshot refresh and the stale card leaves the dock', async () => {
    let seq = 0 as BoardSeq;
    const { h, seed, calls } = await bootStandardApp({
      withoutPendingItems: true,
      overrideCall: async (method, params, fallback, { h: hh }) => {
        if (method === 'seat/decideRosterChange') {
          // 外部客户端抢先拒绝，当前卡的批准随后命中内核 conflict。
          await hh.client.call('seat/decideRosterChange', { ...(params as { taskId: TaskId; gateSeq: BoardSeq }), decision: 'reject' });
        }
        return fallback();
      },
    });
    seq = await proposeRosterChange(h, seed.taskUiId, seed.leadId);
    await expandActionDock();
    const card = await screen.findByTestId(`roster-change-card-${seq}`);
    const before = calls.filter((c) => c.method === 'task/get').length;
    fireEvent.click(within(card).getByRole('button', { name: /批准/ }));
    await waitFor(() => expect(calls.filter((c) => c.method === 'task/get').length).toBeGreaterThan(before));
    await waitFor(() => expect(screen.queryByTestId(`roster-change-card-${seq}`)).not.toBeInTheDocument());
    expect(gatePayload(h, seed.taskUiId, seq).status).toBe('rejected');
    expect(screen.queryByTestId('seat-revised-row')).not.toBeInTheDocument();
  });
});

describe('roster_change card risk disclosure', () => {
  it('flags discardUnmergedWork dismissals so the approver sees local changes will be dropped', async () => {
    const { h, seed } = await bootStandardApp({ withoutPendingItems: true });
    const hireSeq = await h.proposeStaffing(seed.taskUiId, '补两名开发', [
      makeStaffingRow('甲开发', { charter: makeCharter('实现甲模块') }),
      makeStaffingRow('乙开发', { charter: makeCharter('实现乙模块') }),
    ]);
    await h.client.call('staffing/decide', { taskId: seed.taskUiId, proposalSeq: hireSeq, decision: 'approve' });
    await h.orch.handleMcpTool(leadActor(seed.taskUiId, seed.leadId), 'revise_roster', {
      rationale: '成员调整',
      changes: [
        { seat: '甲开发', dismiss: { discardUnmergedWork: true } },
        { seat: '乙开发', dismiss: { discardUnmergedWork: false } },
      ],
    });
    const seq = h.store.board.pendingGates(seed.taskUiId, ['roster_change']).at(-1)!.seq;
    await expandActionDock();
    const card = await screen.findByTestId(`roster-change-card-${seq}`);
    const discarding = within(card).getByTestId('roster-change-item-甲开发');
    expect(discarding).toHaveTextContent('解雇');
    expect(within(discarding).getByTestId('roster-discard-warning')).toHaveTextContent('将丢弃该成员在本任务未合入的工作树改动');
    expect(within(within(card).getByTestId('roster-change-item-乙开发')).queryByTestId('roster-discard-warning')).not.toBeInTheDocument();
  });

  it('shows the structured auto-approve list: clearing vs adding a new command are visibly different', async () => {
    const { h, seed } = await bootStandardApp({
      withoutPendingItems: true,
      onSeed: ({ h: hh, seed: sd }) => {
        const d = hh.store.tasks.getSeat(sd.taskUiId, sd.designerId)!;
        hh.store.tasks.updateSeat(sd.taskUiId, sd.designerId, { permission: 'ask', charter: { ...d.charter, autoApproveCommands: ['npm test'] } });
      },
    });
    const lead = leadActor(seed.taskUiId, seed.leadId);

    await h.orch.handleMcpTool(lead, 'revise_roster', { rationale: '调整放行', changes: [{ seat: '前端设计师', patch: { charter: { autoApproveCommands: [] } } }] });
    const clearSeq = h.store.board.pendingGates(seed.taskUiId, ['roster_change']).at(-1)!.seq;
    await expandActionDock();
    const clearCard = await screen.findByTestId(`roster-change-card-${clearSeq}`);
    const clearDiff = within(clearCard).getByTestId('roster-auto-approve-diff');
    expect(clearDiff).toHaveTextContent('清空自动放行命令');
    expect(clearDiff).toHaveTextContent('撤销npm test');

    await h.orch.handleMcpTool(lead, 'revise_roster', { rationale: '调整放行', changes: [{ seat: '前端设计师', patch: { charter: { autoApproveCommands: ['npm test', 'rm -rf dist'] } } }] });
    const addSeq = h.store.board.pendingGates(seed.taskUiId, ['roster_change']).at(-1)!.seq;
    expect(addSeq).not.toBe(clearSeq);
    const addCard = await screen.findByTestId(`roster-change-card-${addSeq}`);
    const addDiff = within(addCard).getByTestId('roster-auto-approve-diff');
    expect(addDiff).not.toHaveTextContent('清空');
    expect(addDiff).toHaveTextContent('批准后自动放行（跳过逐条审批）共 2 条');
    expect(addDiff).toHaveTextContent('保留npm test');
    expect(addDiff).toHaveTextContent('新增rm -rf dist');
  });
});

describe('roster_change decision receipt navigation', () => {
  it('global search on the receipt text jumps to the merged card; with the 系统 filter the receipt row itself stays visible', async () => {
    const { h, seed, user } = await bootStandardApp({ withoutPendingItems: true });
    const seq = await proposeRosterChange(h, seed.taskUiId, seed.leadId);
    await expandActionDock();
    fireEvent.click(within(await screen.findByTestId(`roster-change-card-${seq}`)).getByRole('button', { name: /拒绝/ }));
    await waitFor(() => expect(gatePayload(h, seed.taskUiId, seq).status).toBe('rejected'));
    const receiptSeq = gatePayload(h, seed.taskUiId, seq).receiptSeq!;
    expect(typeof receiptSeq).toBe('number');
    const receiptRow = await screen.findByTestId(`roster-change-receipt-${seq}`);
    // 回执被并入卡片：时间线中只剩卡片，但仍保留回执序号锚点。
    expect(document.getElementById(`board-seq-${receiptSeq}`)).not.toBeNull();

    await user.click(screen.getByRole('button', { name: /^搜索/ }));
    await user.type(await screen.findByPlaceholderText(/搜索任务标题/), '拒绝了成员变更提议');
    const hit = (await screen.findAllByRole('option')).find((o) => o.textContent?.includes('拒绝了成员变更提议'));
    expect(hit).toBeTruthy();
    await user.click(hit!);
    await waitFor(() => expect(receiptRow.closest('.seq-highlight')).not.toBeNull());


    // 「全部活动 → 系统」会滤掉主控发出的提议卡，此时回执须以原系统行可见且可定位。
    await user.click(screen.getByTestId('timeline-mode-all'));
    await user.click(await screen.findByTestId('timeline-source-system'));
    await waitFor(() => expect(screen.queryByTestId(`roster-change-receipt-${seq}`)).not.toBeInTheDocument());
    const anchor = document.getElementById(`board-seq-${receiptSeq}`);
    expect(anchor).not.toBeNull();
    expect(anchor).toHaveTextContent('拒绝了成员变更提议');
  });
});

describe('ephemeral members', () => {
  it('marks ephemeral rows in the staffing card and ephemeral seats in the member list with 临时, permanent ones stay plain', async () => {
    const { h, seed, user } = await bootStandardApp({ withoutPendingItems: true });
    const seq = await h.proposeStaffing(seed.taskUiId, '临时侦察一下', [
      makeStaffingRow('侦察', { ephemeral: true, access: 'read', permission: 'read_only', charter: makeCharter('只读摸底') }),
    ]);
    await expandActionDock();
    const card = await screen.findByTestId(`staffing-card-${seq}`);
    expect(within(within(card).getByTestId('staffing-row-0')).getByTestId('ephemeral-tag')).toHaveTextContent('临时');

    fireEvent.click(within(card).getByRole('button', { name: /批准开工/ }));
    await waitFor(() => expect(h.store.tasks.seatByHandle(seed.taskUiId, '侦察')?.ephemeral).toBe(true));
    const scoutId = h.store.tasks.seatByHandle(seed.taskUiId, '侦察')!.id;
    await openRightPanel(user);
    const rowOf = async (id: string) => (await screen.findByTestId(`seat-status-${id}`)).closest('div.group') as HTMLElement;
    expect(within(await rowOf(scoutId)).getByTestId('ephemeral-tag')).toHaveTextContent('临时');
    expect(within(await rowOf(seed.designerId)).queryByTestId('ephemeral-tag')).not.toBeInTheDocument();
    expect(h.store.tasks.seatByHandle(seed.taskUiId, '前端设计师')?.ephemeral).toBeFalsy();
  });
});

describe('brainstorm UI removal', () => {
  it('has no brainstorm tool labels, gate parsing or source references left in the desktop renderer', () => {
    expect(Object.keys(SWARM_TOOL_LABELS).some((k) => k.includes('brainstorm'))).toBe(false);
    expect(SWARM_TOOL_LABELS.revise_roster).toBe('修订成员');
    expect(isEventBackedSwarmStep({ kind: 'tool', name: 'mcp__swarm__revise_roster', status: 'completed' })).toBe(true);
    expect(parseGatePayload({ type: 'brainstorm', status: 'ready', topic: 'x', proposals: [] })).toBeNull();

    const root = path.resolve(__dirname, '..');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(p);
        else if (/\.(tsx?|css)$/.test(ent.name) && p !== __filename && /brainstorm|脑暴|头脑风暴/i.test(fs.readFileSync(p, 'utf8'))) offenders.push(path.relative(root, p));
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });
});
