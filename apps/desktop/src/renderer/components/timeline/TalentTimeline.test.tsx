import { beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { BoardSeq, FieldRecordId, ModelRef, SeatId, StaffingRow, TaskId } from '@swarmide/shared';
import { createKernelTestHarness, wrapKernelClient, type KernelTestHarness } from '../../test/kernelTestHarness';
import { SwarmProvider, useSwarm, type SwarmContextValue } from '../../store/SwarmContext';
import { TimelineView } from '../TimelineView';
import { humanizeToolName, isEventBackedSwarmStep } from './toolMeta';

const LEAD_MODEL: ModelRef = { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' };
const DEV_MODEL: ModelRef = { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' };
const DESIGN_MODEL: ModelRef = { backend: 'antigravity', modelId: 'gemini-4-neon-high', effort: 'high' };

beforeEach(() => {
  cleanup();
  window.localStorage.clear();
});

const memberRow = (handle: string, responsibility: string, model: ModelRef): StaffingRow => ({
  handle,
  charter: { responsibility, deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
  model, permission: 'read_only', access: 'read', checks: [], candidateId: null,
});

async function setupTask(h: KernelTestHarness, permission: 'auto_edit' | 'full_access') {
  const created = await h.client.call('task/create', { title: '时间线实测卡测试', projectDir: h.tempDir, lead: LEAD_MODEL, permission });
  const taskId = created.task.id;
  const leadId = created.task.leadSeatId;
  const proposalSeq = await h.proposeStaffing(taskId, '需要协作成员', [
    memberRow('后端开发', '实现核心逻辑', DEV_MODEL),
    memberRow('方案设计', '整理交互方案', DESIGN_MODEL),
  ]);
  if (permission !== 'full_access') await h.client.call('staffing/decide', { taskId, proposalSeq, decision: 'approve' });
  for (const handle of ['后端开发', '方案设计']) {
    const seatId = h.store.seatByHandle(taskId, handle)!.id;
    await h.orch.handleMcpTool({ taskId, seatId, role: 'member' }, 'report_done', { summary: `${handle}完成` });
  }
  return { taskId, leadId };
}

const lead = (taskId: TaskId, leadId: SeatId) => ({ taskId, seatId: leadId, role: 'lead' as const });

/** 可暂停 board/updated 推送的客户端，用来复现确认卡停留在旧内容上的情况。 */
function pausableClient(h: KernelTestHarness) {
  const wrapped = wrapKernelClient(h.client);
  const state = { paused: false };
  const client = {
    call: wrapped.client.call.bind(wrapped.client),
    on: ((event: string, listener: (...args: unknown[]) => void) =>
      wrapped.client.on(event as never, ((...args: unknown[]) => {
        if (event === 'board/updated' && state.paused) return;
        listener(...args);
      }) as never)) as typeof wrapped.client.on,
  };
  return { client, state, emit: wrapped.emit };
}

describe('Timeline field_record_batch card', () => {
  it('confirms edited records and ignores unchecked ones in one decision, then collapses into a receipt', async () => {
    const h = createKernelTestHarness({ withTempDir: true });
    const { taskId, leadId } = await setupTask(h, 'auto_edit');
    const batch = await h.orch.handleMcpTool(lead(taskId, leadId), 'submit_field_records', {
      records: [
        { seatHandle: '后端开发', summary: '边界推理扎实' },
        { seatHandle: '方案设计', summary: '方案表达偏长' },
      ],
    }) as { seq: BoardSeq; records: Array<{ id: FieldRecordId; seatHandle: string }> };
    const devId = batch.records.find((r) => r.seatHandle === '后端开发')!.id;
    const designId = batch.records.find((r) => r.seatHandle === '方案设计')!.id;

    render(<SwarmProvider injectedClient={h.client}><TimelineView /></SwarmProvider>);
    const card = await screen.findByTestId(`field-record-batch-card-${batch.seq}`);
    expect(within(card).getByTestId(`field-record-batch-summary-${devId}`)).toHaveValue('边界推理扎实');
    expect(within(card).getByTestId(`field-record-batch-submit-${batch.seq}`)).toHaveTextContent('确认写入 2 条');

    fireEvent.click(within(card).getByTestId(`field-record-batch-include-${designId}`));
    expect(within(card).getByTestId(`field-record-batch-summary-${designId}`)).toBeDisabled();
    fireEvent.change(within(card).getByTestId(`field-record-batch-summary-${devId}`), { target: { value: '边界推理扎实，缺陷定位快' } });

    const submit = within(card).getByTestId(`field-record-batch-submit-${batch.seq}`);
    expect(submit).toHaveTextContent('写入 1 条 · 忽略 1 条');
    fireEvent.change(within(card).getByTestId(`field-record-batch-summary-${devId}`), { target: { value: ' ' } });
    expect(submit).toBeDisabled();
    expect(card).toHaveTextContent('摘要不能为空');
    fireEvent.change(within(card).getByTestId(`field-record-batch-summary-${devId}`), { target: { value: '边界推理扎实，缺陷定位快' } });
    fireEvent.click(submit);

    const receipt = await screen.findByTestId(`field-record-batch-receipt-${batch.seq}`);
    expect(receipt).toHaveTextContent('已确认 1');
    expect(receipt).toHaveTextContent('已忽略 1');
    expect(h.store.fieldRecord(devId)).toMatchObject({ status: 'confirmed', summary: '边界推理扎实，缺陷定位快' });
    expect(h.store.fieldRecord(designId)?.status).toBe('ignored');
  });

  it('shows a friendly refresh note on expectedDrafts conflict, resets only changed drafts, and succeeds on re-confirm', async () => {
    const h = createKernelTestHarness({ withTempDir: true });
    const { taskId, leadId } = await setupTask(h, 'auto_edit');
    const first = await h.orch.handleMcpTool(lead(taskId, leadId), 'submit_field_records', {
      records: [{ seatHandle: '后端开发', summary: '原始草稿摘要' }],
    }) as { seq: BoardSeq; records: Array<{ id: FieldRecordId }> };
    const devId = first.records[0]!.id;
    const { client, state } = pausableClient(h);

    render(<SwarmProvider injectedClient={client}><TimelineView /></SwarmProvider>);
    const card = await screen.findByTestId(`field-record-batch-card-${first.seq}`);
    fireEvent.change(within(card).getByTestId(`field-record-batch-summary-${devId}`), { target: { value: '我改过的摘要' } });

    // 主控在同一张确认卡里追加一条草稿，但界面还没收到推送。
    state.paused = true;
    await h.orch.handleMcpTool(lead(taskId, leadId), 'submit_field_records', {
      records: [{ seatHandle: '方案设计', summary: '主控追加的草稿' }],
    });
    fireEvent.click(within(card).getByTestId(`field-record-batch-submit-${first.seq}`));

    const note = await within(card).findByTestId(`field-record-batch-conflict-${first.seq}`);
    expect(note).toHaveTextContent('请重新核对后再提交');
    expect(h.store.fieldRecordsFiltered({ status: 'confirmed', taskId })).toHaveLength(0);
    await waitFor(() => expect(within(card).getAllByRole('checkbox')).toHaveLength(2));
    // 未变化的草稿保留用户编辑。
    expect(within(card).getByTestId(`field-record-batch-summary-${devId}`)).toHaveValue('我改过的摘要');

    state.paused = false;
    fireEvent.click(within(card).getByTestId(`field-record-batch-submit-${first.seq}`));
    await screen.findByTestId(`field-record-batch-receipt-${first.seq}`);
    const confirmed = h.store.fieldRecordsFiltered({ status: 'confirmed', taskId });
    expect(confirmed.map((r) => r.summary).sort()).toEqual(['主控追加的草稿', '我改过的摘要']);
  });
});

describe('Timeline profile_update_proposal card', () => {
  it('shows diff, status transition and evidence count, then approves into a versioned receipt', async () => {
    const h = createKernelTestHarness({ withTempDir: true });
    const { taskId, leadId } = await setupTask(h, 'full_access');
    const sub = await h.orch.handleMcpTool(lead(taskId, leadId), 'submit_field_records', {
      records: [{ seatHandle: '后端开发', summary: '复杂边界推理稳健' }],
    }) as { records: Array<{ id: FieldRecordId }> };
    await h.client.call('seat/setPermission', { taskId, seatId: leadId, permission: 'auto_edit' });
    const proposal = await h.orch.handleMcpTool(lead(taskId, leadId), 'propose_profile_update', {
      profileKey: 'codex::gpt-6.2-astra',
      rationale: '本次实测支撑一条擅长观察',
      ops: [{ op: 'add', kind: 'strengths', text: '复杂边界推理稳健', evidenceRecordIds: [sub.records[0]!.id] }],
    }) as { gateSeq: BoardSeq };

    render(<SwarmProvider injectedClient={h.client}><TimelineView /></SwarmProvider>);
    const card = await screen.findByTestId(`profile-proposal-card-${proposal.gateSeq}`);
    expect(card).toHaveTextContent('codex::gpt-6.2-astra');
    expect(card).toHaveTextContent('关联 1 条实测证据');
    const line = within(card).getByTestId('profile-proposal-diff-line');
    expect(line).toHaveTextContent('新增');
    expect(line).toHaveTextContent('擅长');
    expect(line).toHaveTextContent('进入观察期');

    fireEvent.click(within(card).getByRole('button', { name: '批准变更' }));
    const receipt = await screen.findByTestId(`profile-proposal-receipt-${proposal.gateSeq}`);
    expect(receipt).toHaveTextContent('画像变更已批准');
    expect(receipt).toHaveTextContent('版本 r1');
    expect(h.store.latestRevision('codex::gpt-6.2-astra')).toBe(1);
  });
});

describe('Timeline full_access auto-recorded notice', () => {
  it('renders a compact row with details and one-click undo that revokes the whole batch', async () => {
    const h = createKernelTestHarness({ withTempDir: true });
    const { taskId, leadId } = await setupTask(h, 'full_access');
    const sub = await h.orch.handleMcpTool(lead(taskId, leadId), 'submit_field_records', {
      records: [
        { seatHandle: '后端开发', summary: '实现稳健' },
        { seatHandle: '方案设计', summary: '方案清晰' },
      ],
    }) as { records: Array<{ id: FieldRecordId }> };

    render(<SwarmProvider injectedClient={h.client}><TimelineView /></SwarmProvider>);
    const row = await screen.findByTestId('field-record-recorded-row');
    const seq = row.getAttribute('data-seq');
    expect(row).toHaveTextContent('已自动记录 2 条模型实测');
    expect(row).toHaveTextContent('@后端开发');

    fireEvent.click(within(row).getByTestId(`field-record-notice-toggle-${seq}`));
    expect(within(row).getByTestId(`field-record-notice-details-${seq}`)).toHaveTextContent('方案清晰');

    fireEvent.click(within(row).getByTestId(`field-record-notice-undo-${seq}`));
    await waitFor(() => {
      const btn = screen.getByTestId(`field-record-notice-undo-${seq}`);
      expect(btn).toHaveTextContent('已撤销');
      expect(btn).toBeDisabled();
    });
    expect(screen.getByTestId('field-record-recorded-row')).toHaveAttribute('data-revoked', 'true');
    for (const r of sub.records) expect(h.store.fieldRecord(r.id)?.status).toBe('revoked');
  });

  it('labels new talent MCP tools in Chinese and treats board-backed ones as event-backed', () => {
    expect(humanizeToolName('mcp__swarm__submit_field_records', '').label).toBe('提交实测记录');
    expect(humanizeToolName('mcp__swarm__revoke_field_records', '').label).toBe('撤销实测记录');
    expect(humanizeToolName('mcp__swarm__propose_profile_update', '').label).toBe('更新模型画像');
    expect(humanizeToolName('mcp__swarm__talent_profile_get', '').label).toBe('查阅模型简历');
    expect(isEventBackedSwarmStep({ kind: 'tool', name: 'mcp__swarm__submit_field_records', status: 'completed' })).toBe(true);
    expect(isEventBackedSwarmStep({ kind: 'tool', name: 'mcp__swarm__talent_profile_get', status: 'completed' })).toBe(false);
  });
});

describe('Round-1 review regressions (timeline)', () => {
  it('renders an off-page pending batch from the authoritative snapshot, refreshes it on conflict and re-confirms while pushes stay paused', async () => {
    const h = createKernelTestHarness({ withTempDir: true });
    const { taskId, leadId } = await setupTask(h, 'auto_edit');
    const batch = await h.orch.handleMcpTool(lead(taskId, leadId), 'submit_field_records', {
      records: [{ seatHandle: '后端开发', summary: '旧页草稿' }],
    }) as { seq: BoardSeq; records: Array<{ id: FieldRecordId }> };
    const devId = batch.records[0]!.id;
    const base = Date.now();
    for (let i = 0; i < 210; i++) {
      h.store.appendEvent({ taskId, kind: 'system', from: { kind: 'kernel' }, body: `填充事件 ${i}`, createdAt: base + i });
    }
    const { client, state } = pausableClient(h);
    let ctx!: SwarmContextValue;
    function Probe() { ctx = useSwarm(); return null; }

    render(<SwarmProvider injectedClient={client}><Probe /><TimelineView /></SwarmProvider>);
    const orphan = await screen.findByTestId('timeline-orphan-talent-gates');
    const card = within(orphan).getByTestId(`field-record-batch-card-${batch.seq}`);
    expect(within(card).getByTestId(`field-record-batch-summary-${devId}`)).toHaveValue('旧页草稿');

    state.paused = true;
    await h.orch.handleMcpTool(lead(taskId, leadId), 'submit_field_records', {
      records: [{ seatHandle: '后端开发', summary: '主控改写的草稿' }],
    });
    fireEvent.click(within(card).getByTestId(`field-record-batch-submit-${batch.seq}`));
    await within(card).findByTestId(`field-record-batch-conflict-${batch.seq}`);
    expect(h.store.fieldRecordsFiltered({ status: 'confirmed', taskId })).toHaveLength(0);
    await waitFor(() => expect(within(card).getByTestId(`field-record-batch-summary-${devId}`)).toHaveValue('主控改写的草稿'));

    // 推送仍暂停，按提示再次确认应带上刷新后的草稿并成功，且立即原位显示终态回执。
    fireEvent.click(within(card).getByTestId(`field-record-batch-submit-${batch.seq}`));
    const receipt = await within(orphan).findByTestId(`field-record-batch-receipt-${batch.seq}`);
    expect(receipt).toHaveTextContent('已确认 1');
    expect(h.store.fieldRecord(devId)).toMatchObject({ status: 'confirmed', summary: '主控改写的草稿' });
    // 快照刷新后它已不在待处理列表里，回执仍保留在原位。
    await act(async () => { await ctx.refreshActiveSnapshot(); });
    expect(within(screen.getByTestId('timeline-orphan-talent-gates')).getByTestId(`field-record-batch-receipt-${batch.seq}`)).toHaveTextContent('已确认 1');
  });

  it('keeps an in-session card that fell behind the latest page in sync: conflict re-confirm, then final receipt', async () => {
    const h = createKernelTestHarness({ withTempDir: true });
    const { taskId, leadId } = await setupTask(h, 'auto_edit');
    const batch = await h.orch.handleMcpTool(lead(taskId, leadId), 'submit_field_records', {
      records: [{ seatHandle: '后端开发', summary: '会话内旧卡草稿' }],
    }) as { seq: BoardSeq; records: Array<{ id: FieldRecordId }> };
    const devId = batch.records[0]!.id;
    const { client, state, emit } = pausableClient(h);
    let ctx!: SwarmContextValue;
    function Probe() { ctx = useSwarm(); return null; }
    render(<SwarmProvider injectedClient={client}><Probe /><TimelineView /></SwarmProvider>);
    const card = await screen.findByTestId(`field-record-batch-card-${batch.seq}`);

    // 会话中又来了 210 条新事件，这张卡已不在最近一页里，但仍留在 boardEvents 中。
    const base = Date.now();
    for (let i = 0; i < 210; i++) {
      emit('board/appended', { event: h.store.appendEvent({ taskId, kind: 'system', from: { kind: 'kernel' }, body: `填充 ${i}`, createdAt: base + i }) });
    }
    await act(async () => { await ctx.refreshActiveSnapshot(); });
    expect(ctx.boardEvents.some((e) => e.seq === batch.seq)).toBe(true);

    state.paused = true;
    await h.orch.handleMcpTool(lead(taskId, leadId), 'submit_field_records', {
      records: [{ seatHandle: '后端开发', summary: '主控在旧卡上改写' }],
    });
    fireEvent.click(within(card).getByTestId(`field-record-batch-submit-${batch.seq}`));
    await within(card).findByTestId(`field-record-batch-conflict-${batch.seq}`);
    // boardEvents 里的旧副本仍是旧摘要，卡片应按权威快照显示新摘要。
    expect((ctx.boardEvents.find((e) => e.seq === batch.seq)!.payload as { records: Array<{ summary: string }> }).records[0]!.summary).toBe('会话内旧卡草稿');
    await waitFor(() => expect(within(card).getByTestId(`field-record-batch-summary-${devId}`)).toHaveValue('主控在旧卡上改写'));

    fireEvent.click(within(card).getByTestId(`field-record-batch-submit-${batch.seq}`));
    // 推送仍暂停、未主动刷新：回执直接来自决定接口的回包。
    const receipt = await screen.findByTestId(`field-record-batch-receipt-${batch.seq}`);
    expect(receipt).toHaveTextContent('已确认 1');
    expect(h.store.fieldRecord(devId)).toMatchObject({ status: 'confirmed', summary: '主控在旧卡上改写' });
  });

  it('switches a profile proposal card to its versioned receipt from the decision result while pushes are paused', async () => {
    const h = createKernelTestHarness({ withTempDir: true });
    const { taskId, leadId } = await setupTask(h, 'full_access');
    const sub = await h.orch.handleMcpTool(lead(taskId, leadId), 'submit_field_records', {
      records: [{ seatHandle: '后端开发', summary: '复杂边界推理稳健' }],
    }) as { records: Array<{ id: FieldRecordId }> };
    await h.client.call('seat/setPermission', { taskId, seatId: leadId, permission: 'auto_edit' });
    const proposal = await h.orch.handleMcpTool(lead(taskId, leadId), 'propose_profile_update', {
      profileKey: 'codex::gpt-6.2-astra', rationale: '补一条擅长观察',
      ops: [{ op: 'add', kind: 'strengths', text: '复杂边界推理稳健', evidenceRecordIds: [sub.records[0]!.id] }],
    }) as { gateSeq: BoardSeq };
    const { client, state } = pausableClient(h);
    render(<SwarmProvider injectedClient={client}><TimelineView /></SwarmProvider>);
    const card = await screen.findByTestId(`profile-proposal-card-${proposal.gateSeq}`);
    state.paused = true;
    fireEvent.click(within(card).getByRole('button', { name: '批准变更' }));
    const receipt = await screen.findByTestId(`profile-proposal-receipt-${proposal.gateSeq}`);
    expect(receipt).toHaveTextContent('画像变更已批准');
    expect(receipt).toHaveTextContent('版本 r1');
  });

  it('reports a refresh failure and keeps edits when both conflict refreshes fail', async () => {
    const h = createKernelTestHarness({ withTempDir: true });
    const { taskId, leadId } = await setupTask(h, 'auto_edit');
    const batch = await h.orch.handleMcpTool(lead(taskId, leadId), 'submit_field_records', {
      records: [{ seatHandle: '后端开发', summary: '原始草稿' }],
    }) as { seq: BoardSeq; records: Array<{ id: FieldRecordId }> };
    const devId = batch.records[0]!.id;
    const { client: inner, state } = pausableClient(h);
    let failRefresh = false;
    const client = {
      ...inner,
      call: ((method: string, params: unknown) => (failRefresh && (method === 'task/get' || method === 'board/page')
        ? Promise.reject(new Error('网络中断'))
        : inner.call(method as never, params as never))) as typeof inner.call,
    };
    render(<SwarmProvider injectedClient={client}><TimelineView /></SwarmProvider>);
    const card = await screen.findByTestId(`field-record-batch-card-${batch.seq}`);
    fireEvent.change(within(card).getByTestId(`field-record-batch-summary-${devId}`), { target: { value: '我的编辑' } });
    state.paused = true;
    await h.orch.handleMcpTool(lead(taskId, leadId), 'submit_field_records', { records: [{ seatHandle: '后端开发', summary: '主控改写' }] });
    failRefresh = true;
    fireEvent.click(within(card).getByTestId(`field-record-batch-submit-${batch.seq}`));
    expect(await within(card).findByRole('alert')).toHaveTextContent('刷新确认卡失败，你的编辑已保留');
    expect(within(card).queryByTestId(`field-record-batch-conflict-${batch.seq}`)).not.toBeInTheDocument();
    expect(within(card).getByTestId(`field-record-batch-summary-${devId}`)).toHaveValue('我的编辑');
  });
});
