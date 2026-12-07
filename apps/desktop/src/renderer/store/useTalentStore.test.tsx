import { attentionGates } from './taskState';
import fs from 'node:fs';
import path from 'node:path';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { BoardSeq, FieldRecordId, KernelClient, ModelRef, SeatId, StaffingRow, TaskId } from '@swarmide/shared';
import { createKernelTestHarness, withRpcOverrides, wrapKernelClient, type KernelTestHarness } from '../test/kernelTestHarness';
import { ActionDock } from '../components/ActionDock';
import { SwarmProvider, useSwarm, type SwarmContextValue } from './SwarmContext';

const LEAD_MODEL: ModelRef = { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' };
const DEV_MODEL: ModelRef = { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' };
const DESIGN_MODEL: ModelRef = { backend: 'antigravity', modelId: 'gemini-4-neon-high', effort: 'high' };
const SOL_MODEL: ModelRef = { backend: 'codex', modelId: 'gpt-6.2-sol', effort: 'medium' };
const ASTRA_KEY = 'codex::gpt-6.2-astra';

beforeEach(() => { cleanup(); window.localStorage.clear(); });

const makeRow = (handle: string, responsibility: string, model: ModelRef): StaffingRow => ({
  handle, model, permission: 'read_only', access: 'read', checks: [], candidateId: null,
  charter: { responsibility, deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
});

const leadMcp = <T = unknown>(h: KernelTestHarness, taskId: TaskId, seatId: SeatId, tool: string, args: Record<string, unknown>) =>
  h.orch.handleMcpTool({ taskId, seatId, role: 'lead' }, tool, args) as Promise<T>;

const astraProfile = (ctx: SwarmContextValue) => ctx.talentProfiles?.profiles.find((p) => p.profileKey === ASTRA_KEY);

function filterEvents(base: KernelClient, shouldDrop: (event: string) => boolean): KernelClient {
  return {
    call: base.call.bind(base),
    on: ((event: string, listener: (...args: unknown[]) => void) =>
      base.on(event as never, ((...args: unknown[]) => { if (!shouldDrop(event)) listener(...args); }) as never)) as typeof base.on,
  };
}

async function mountSwarm(client: KernelClient, extra?: ReactNode) {
  let ctx!: SwarmContextValue;
  function Probe() { ctx = useSwarm(); return null; }
  const view = render(<SwarmProvider injectedClient={client}><Probe />{extra}</SwarmProvider>);
  await waitFor(() => expect(ctx.loading).toBe(false));
  return { get ctx() { return ctx; }, unmount: view.unmount };
}

async function setupTaskWithMembers(
  h: KernelTestHarness,
  opts: { title?: string; permission?: 'auto_edit' | 'full_access'; withSecondMember?: boolean } = {},
): Promise<{ taskId: TaskId; leadId: SeatId; devId: SeatId; designId: SeatId | null }> {
  const perm = opts.permission ?? 'auto_edit';
  const created = await h.client.call('task/create', { title: opts.title ?? '模型简历测试任务', projectDir: h.tempDir, lead: LEAD_MODEL, permission: perm });
  const taskId = created.task.id, leadId = created.task.leadSeatId;
  const rows: StaffingRow[] = [
    ...(!h.store.tasks.seatByHandle(taskId, '后端开发') ? [makeRow('后端开发', '实现核心逻辑并补充单测', DEV_MODEL)] : []),
    ...(opts.withSecondMember && !h.store.tasks.seatByHandle(taskId, '方案设计') ? [makeRow('方案设计', '整理交互方案与权衡', DESIGN_MODEL)] : []),
  ];
  if (rows.length) {
    const proposalSeq = await h.proposeStaffing(taskId, '需要协作成员', rows);
    if (perm !== 'full_access') await h.client.call('staffing/decide', { taskId, proposalSeq, decision: 'approve' });
  }
  const devId = h.store.tasks.seatByHandle(taskId, '后端开发')!.id;
  await h.orch.handleMcpTool({ taskId, seatId: devId, role: 'member' }, 'report_done', { summary: '完成后端边界排查与实现方案' });
  let designId: SeatId | null = null;
  if (opts.withSecondMember) {
    designId = h.store.tasks.seatByHandle(taskId, '方案设计')!.id;
    await h.orch.handleMcpTool({ taskId, seatId: designId, role: 'member' }, 'report_done', { summary: '完成设计权衡输出' });
  }
  return { taskId, leadId, devId, designId };
}

describe('SwarmStore talent profiles & RPC actions', () => {
  it('loads talentProfiles on bootstrap, syncs on talent/updated, and discards stale profile responses', async () => {
    const h = createKernelTestHarness({ withTempDir: true });
    const { taskId, leadId } = await setupTaskWithMembers(h, { permission: 'full_access' });

    let releaseSlow: (() => void) | null = null, delayNext = false;
    const wrapped = wrapKernelClient(withRpcOverrides(h.client, {
      'talent/profiles': async (res) => {
        if (delayNext) { delayNext = false; await new Promise<void>((r) => { releaseSlow = r; }); }
        return res;
      },
    }));

    const view = await mountSwarm(wrapped.client);
    try {
      expect(view.ctx.talentProfiles?.mirror.state).toBe('synced');
      const initialRecords = view.ctx.fieldRecords.length;

      delayNext = true;
      const slowPromise = view.ctx.refreshTalentProfiles();
      await waitFor(() => expect(releaseSlow).not.toBeNull());

      await act(async () => {
        await leadMcp(h, taskId, leadId, 'submit_field_records', { records: [{ seatHandle: '后端开发', summary: '逻辑排查稳健，表达清晰' }] });
      });
      await waitFor(() => expect(view.ctx.fieldRecords.length).toBe(initialRecords + 1));
      await waitFor(() => expect(astraProfile(view.ctx)?.totals.records).toBe(1));

      releaseSlow!();
      await slowPromise;
      expect(astraProfile(view.ctx)?.totals.records).toBe(1);
    } finally {
      view.unmount();
    }
  });

  it('supports batch decision, user-created lead record, profile detail lookup, revocation, and silent-event fallback', async () => {
    const h = createKernelTestHarness({ withTempDir: true });
    const { taskId, leadId } = await setupTaskWithMembers(h, { permission: 'auto_edit', withSecondMember: true });
    const submitted = await leadMcp<{ mode: string; seq: BoardSeq; records: { id: FieldRecordId; seatHandle: string }[] }>(
      h, taskId, leadId, 'submit_field_records',
      { records: [{ seatHandle: '后端开发', summary: '边界推理扎实，问题定位准确' }, { seatHandle: '方案设计', summary: '方案视角清晰，权衡充分' }] },
    );
    expect(submitted.mode).toBe('pending_user_confirmation');

    const view = await mountSwarm(filterEvents(h.client, (e) => e === 'talent/updated'));
    try {
      expect(view.ctx.fieldRecords).toHaveLength(0);
      const devRecId = submitted.records.find((r) => r.seatHandle === '后端开发')!.id;
      const designRecId = submitted.records.find((r) => r.seatHandle === '方案设计')!.id;

      const batchRes = await act(async () => view.ctx.decideFieldRecordBatch({
        taskId, gateSeq: submitted.seq,
        items: [{ recordId: devRecId, action: 'confirm', summary: '边界推理扎实，缺陷定位快' }, { recordId: designRecId, action: 'ignore' }],
      }));
      expect(batchRes.confirmed).toHaveLength(1);
      expect(batchRes.ignored).toHaveLength(1);
      await waitFor(() => expect(view.ctx.fieldRecords.some((r) => r.id === devRecId && r.summary === '边界推理扎实，缺陷定位快')).toBe(true));
      expect(astraProfile(view.ctx)?.totals.records).toBe(1);

      const userRec = await act(async () => view.ctx.createUserFieldRecord({ taskId, seatId: leadId, summary: '任务拆解清晰，派活节奏稳健', roleCategory: 'lead' }));
      expect(userRec.evaluator).toBe('user');
      await waitFor(() => expect(view.ctx.fieldRecords.some((r) => r.id === userRec.id)).toBe(true));

      const detail = await view.ctx.getTalentProfile(ASTRA_KEY);
      expect(detail.profileKey).toBe(ASTRA_KEY);
      expect(detail.recentRecords.some((r) => r.id === devRecId)).toBe(true);

      const revokeRes = await act(async () => view.ctx.revokeFieldRecords({ recordIds: [devRecId], reason: '测试撤销' }));
      expect(revokeRes.revoked).toHaveLength(1);
      expect(revokeRes.affectedProfiles).toContain(ASTRA_KEY);
      await waitFor(() => expect(view.ctx.fieldRecords.some((r) => r.id === devRecId)).toBe(false));
      expect(astraProfile(view.ctx)?.totals.records ?? 0).toBe(0);
    } finally {
      view.unmount();
    }
  });

  it('approves, rejects, and rolls back L3 profile proposals while keeping talentProfiles synced', async () => {
    const h = createKernelTestHarness({ withTempDir: true });
    const { taskId, leadId } = await setupTaskWithMembers(h, { permission: 'full_access' });
    const sub = await leadMcp<{ records: { id: FieldRecordId }[] }>(h, taskId, leadId, 'submit_field_records', {
      records: [{ seatHandle: '后端开发', summary: '复杂边界推理稳健，少遗漏' }],
    });
    const recId = sub.records[0]!.id;

    await h.client.call('seat/setPermission', { taskId, seatId: leadId, permission: 'auto_edit' });
    const prop1 = await leadMcp<{ gateSeq: BoardSeq }>(h, taskId, leadId, 'propose_profile_update', {
      profileKey: ASTRA_KEY, rationale: '结合本次实测先记录一条擅长观察',
      ops: [{ op: 'add', kind: 'strengths', text: '复杂边界推理稳健', evidenceRecordIds: [recId] }],
    });

    const view = await mountSwarm(h.client);
    try {
      const approved = await act(async () => view.ctx.decideProfileProposal({ taskId, gateSeq: prop1.gateSeq, decision: 'approve' }));
      expect(approved).toMatchObject({ decision: 'approve', rev: 1 });
      await waitFor(() => {
        const prof = astraProfile(view.ctx);
        expect(prof?.latestRev).toBe(1);
        expect(prof?.claims.some((c) => c.text === '复杂边界推理稳健' && c.status === 'observation')).toBe(true);
      });

      const rolled = await act(async () => view.ctx.rollbackProfileRevision(ASTRA_KEY, 0));
      expect(rolled).toMatchObject({ restoredFromRev: 0, rev: 2 });
      await waitFor(() => {
        const prof = astraProfile(view.ctx);
        expect(prof?.latestRev).toBe(2);
        expect(prof?.claims.filter((c) => c.status !== 'archived')).toHaveLength(0);
      });

      const prop2 = await act(async () => leadMcp<{ gateSeq: BoardSeq }>(h, taskId, leadId, 'propose_profile_update', {
        profileKey: ASTRA_KEY, rationale: '补充一条待审短板观察',
        ops: [{ op: 'add', kind: 'weaknesses', text: '长文输出偏冗长', evidenceRecordIds: [recId] }],
      }));
      const rejected = await act(async () => view.ctx.decideProfileProposal({ taskId, gateSeq: prop2.gateSeq, decision: 'reject' }));
      expect(rejected).toMatchObject({ decision: 'reject', rev: null });
      const detail = await view.ctx.getTalentProfile(ASTRA_KEY);
      expect(detail.latestRev).toBe(2);
      expect(detail.claims.some((c) => c.text === '长文输出偏冗长')).toBe(false);
    } finally {
      view.unmount();
    }
  });

  it('detects roster.md mirror conflict and resolves via import and overwrite', async () => {
    const h = createKernelTestHarness({ withTempDir: true });
    const { taskId, leadId } = await setupTaskWithMembers(h, { permission: 'full_access' });
    await leadMcp(h, taskId, leadId, 'submit_field_records', { records: [{ seatHandle: '后端开发', summary: '原始实测结论文本' }] });
    const rosterPath = path.join(h.tempDir!, 'roster.md');
    expect(fs.existsSync(rosterPath)).toBe(true);

    const view = await mountSwarm(h.client);
    try {
      expect(view.ctx.talentProfiles?.mirror.state).toBe('synced');

      const beforeDisk = fs.readFileSync(rosterPath, 'utf8');
      expect(beforeDisk).toContain('原始实测结论文本');
      fs.writeFileSync(rosterPath, beforeDisk.replace('原始实测结论文本', '手工润色后的实测结论'), 'utf8');
      h.roster.flushMirror();

      await act(async () => { await view.ctx.refreshTalentProfiles(); });
      expect(view.ctx.talentProfiles?.mirror.state).toBe('conflict');

      const imported = await act(async () => view.ctx.resolveTalentMirrorConflict('import'));
      expect(imported).toMatchObject({ imported: 1, skipped: [], mirror: { state: 'synced' } });
      await waitFor(() => expect(view.ctx.talentProfiles?.mirror.state).toBe('synced'));
      expect(view.ctx.fieldRecords.some((r) => r.summary === '手工润色后的实测结论')).toBe(true);

      const syncedDisk = fs.readFileSync(rosterPath, 'utf8');
      fs.writeFileSync(rosterPath, syncedDisk.replace('<!-- swarmide:managed:profiles:end -->', '- 手工直接改动了受控画像区\n<!-- swarmide:managed:profiles:end -->'), 'utf8');
      h.roster.flushMirror();

      await act(async () => { await view.ctx.refreshTalentProfiles(); });
      expect(view.ctx.talentProfiles?.mirror.state).toBe('conflict');

      const failedImport = await act(async () => view.ctx.resolveTalentMirrorConflict('import'));
      expect(failedImport.imported).toBe(0);
      expect(failedImport.skipped.length).toBeGreaterThan(0);
      expect(failedImport.mirror.state).toBe('conflict');
      await waitFor(() => expect(view.ctx.talentProfiles?.mirror.message).toBe(failedImport.mirror.message));

      const overwritten = await act(async () => view.ctx.resolveTalentMirrorConflict('overwrite'));
      expect(overwritten.mirror.state).toBe('synced');
      await waitFor(() => expect(view.ctx.talentProfiles?.mirror.state).toBe('synced'));
    } finally {
      view.unmount();
    }
  });
});

describe('ActionDock new talent gate adaptation & regression', () => {
  it('renders pending profile_update_proposal and field_record_batch in ActionDock and resolves both inline', async () => {
    const h = createKernelTestHarness({ withTempDir: true });
    const { taskId, leadId, devId } = await setupTaskWithMembers(h, { permission: 'auto_edit', withSecondMember: true });
    const confirmedRec = await h.client.call('fieldRecord/userCreate', { taskId, seatId: devId, summary: '已有确认实测用于支撑画像提议' });
    const batch = await leadMcp<{ seq: BoardSeq }>(h, taskId, leadId, 'submit_field_records', { records: [{ seatHandle: '方案设计', summary: '方案权衡清晰，适合多选项探索' }] });
    const proposal = await leadMcp<{ gateSeq: BoardSeq }>(h, taskId, leadId, 'propose_profile_update', {
      profileKey: ASTRA_KEY, rationale: '补充一条高把握的工程能力观察',
      ops: [{ op: 'add', kind: 'strengths', text: '接口契约与边界把控严谨', evidenceRecordIds: [confirmedRec.id] }],
    });

    const view = await mountSwarm(h.client, <ActionDock />);
    const dock = await screen.findByTestId('composer-action-dock');
    expect(dock).toHaveTextContent('待确认2');
    expect(within(dock).getByTestId('action-dock-top-title')).toHaveTextContent(`画像变更提议：${ASTRA_KEY}`);

    fireEvent.click(within(dock).getByRole('button', { name: '展开' }));
    const proposalCard = await screen.findByTestId(`profile-proposal-dock-${proposal.gateSeq}`);
    const batchCard = await screen.findByTestId(`field-record-batch-dock-${batch.seq}`);
    expect(proposalCard).toHaveTextContent('接口契约与边界把控严谨');
    expect(batchCard).toHaveTextContent('方案权衡清晰，适合多选项探索');

    fireEvent.click(within(proposalCard).getByRole('button', { name: '批准变更' }));
    await waitFor(() => expect(screen.queryByTestId(`profile-proposal-dock-${proposal.gateSeq}`)).not.toBeInTheDocument());
    expect(screen.getByTestId('composer-action-dock')).toHaveTextContent('待确认1');

    fireEvent.click(within(batchCard).getByRole('button', { name: '全部确认写入' }));
    await waitFor(() => expect(screen.queryByTestId('composer-action-dock')).not.toBeInTheDocument());

    const detail = await view.ctx.getTalentProfile(ASTRA_KEY);
    expect(detail.claims.some((c) => c.text === '接口契约与边界把控严谨')).toBe(true);
  });

  it('keeps legacy field_record card working and does not inflate blocking 待你处理 count with confirmation gates', async () => {
    const h = createKernelTestHarness({ withTempDir: true });
    const { taskId, leadId } = await setupTaskWithMembers(h, { permission: 'auto_edit' });
    await h.proposeStaffing(taskId, '补充 1 位审查官', [makeRow('独立审查', '只读审查代码', SOL_MODEL)]);
    const batch = await leadMcp<{ seq: BoardSeq }>(h, taskId, leadId, 'submit_field_records', { records: [{ seatHandle: '后端开发', summary: '单测覆盖完整' }] });

    const legacyRecord = {
      id: 'fr_legacy_dock_1' as FieldRecordId, candidateId: 'cand-astra' as never, taskId, seatHandle: '旧版岗位',
      summary: '旧版单条实测记录待确认',
      metrics: { reviewRounds: 1, blockersRaised: 0, blockersUpheld: 0, wallMinutes: 8, outputTokens: 1200 },
      confirmedByUser: false, createdAt: Date.now(),
    };
    h.store.talent.insertFieldRecord(legacyRecord);
    h.store.board.appendEvent({ taskId, kind: 'gate', from: { kind: 'kernel' }, body: '实测记录待确认', payload: { type: 'field_record', record: legacyRecord }, createdAt: Date.now() });

    render(<SwarmProvider injectedClient={h.client}><ActionDock /></SwarmProvider>);
    const dock = await screen.findByTestId('composer-action-dock');
    expect(dock).toHaveTextContent('待你处理1');

    fireEvent.click(within(dock).getByRole('button', { name: '展开' }));
    expect(await screen.findByText('招聘计划审批')).toBeInTheDocument();
    expect(await screen.findByTestId(`field-record-batch-dock-${batch.seq}`)).toBeInTheDocument();
    expect(await screen.findByText('旧版单条实测记录待确认')).toBeInTheDocument();
  });

  it('distinguishes add(promote=false) observation vs add(promote=true) direct stable promotion before approval', async () => {
    const h = createKernelTestHarness({ withTempDir: true });
    const t1 = await setupTaskWithMembers(h, { title: '跨任务证据一', permission: 'auto_edit' });
    const rec1 = await h.client.call('fieldRecord/userCreate', { taskId: t1.taskId, seatId: t1.devId, summary: '任务一边界推理稳健' });
    const t2 = await setupTaskWithMembers(h, { title: '跨任务证据二', permission: 'auto_edit' });
    const rec2 = await h.client.call('fieldRecord/userCreate', { taskId: t2.taskId, seatId: t2.devId, summary: '任务二边界推理同样稳健' });

    const mkProp = (promote: boolean) => leadMcp<{ gateSeq: BoardSeq }>(h, t2.taskId, t2.leadId, 'propose_profile_update', {
      profileKey: ASTRA_KEY, rationale: '同文案同证据对比测试',
      ops: [{ op: 'add', kind: 'strengths', text: '边界推理稳定可靠', evidenceRecordIds: [rec1.id, rec2.id], promote }],
    });
    const [obsProp, stableProp] = [await mkProp(false), await mkProp(true)];

    const view = await mountSwarm(h.client, <ActionDock />);
    await act(async () => { await view.ctx.selectTask(t2.taskId); });

    const dock = await screen.findByTestId('composer-action-dock');
    fireEvent.click(within(dock).getByRole('button', { name: '展开' }));
    const obsCard = await screen.findByTestId(`profile-proposal-dock-${obsProp.gateSeq}`);
    const stableCard = await screen.findByTestId(`profile-proposal-dock-${stableProp.gateSeq}`);

    expect(obsCard).toHaveTextContent('目标：观察期');
    expect(obsCard).not.toHaveTextContent('直写稳定画像');
    expect(within(obsCard).getByRole('button', { name: '批准变更' })).toBeInTheDocument();

    expect(stableCard).toHaveTextContent('直写稳定画像');
    expect(stableCard).toHaveTextContent('写入稳定画像');
    expect(within(stableCard).getByRole('button', { name: '批准并写入稳定画像' })).toBeInTheDocument();
  });

  it('recovers pending field_record_batch and profile_update_proposal across >200 board events on task reopen/switch without inflating blocking count', async () => {
    const h = createKernelTestHarness({ withTempDir: true });
    const t1 = await setupTaskWithMembers(h, { title: '跨分页恢复任务', permission: 'auto_edit', withSecondMember: true });
    const confirmed = await h.client.call('fieldRecord/userCreate', { taskId: t1.taskId, seatId: t1.devId, summary: '跨分页测试支撑实测' });
    const batch = await leadMcp<{ seq: BoardSeq }>(h, t1.taskId, t1.leadId, 'submit_field_records', { records: [{ seatHandle: '方案设计', summary: '跨分页待确认批量草稿' }] });
    const proposal = await leadMcp<{ gateSeq: BoardSeq }>(h, t1.taskId, t1.leadId, 'propose_profile_update', {
      profileKey: ASTRA_KEY, rationale: '跨分页待审画像提议',
      ops: [{ op: 'add', kind: 'strengths', text: '跨分页保留的画像观察', evidenceRecordIds: [confirmed.id] }],
    });

    const baseAt = Date.now();
    h.store.tx(() => {
      for (let i = 0; i < 210; i++) h.store.board.appendEvent({ taskId: t1.taskId, kind: 'user_message', from: { kind: 'user' }, body: `普通看板消息 ${i}`, createdAt: baseAt + i });
    });
    const t2 = await h.client.call('task/create', { title: '切换目标任务', projectDir: null, lead: LEAD_MODEL, permission: 'auto_edit' });

    const view = await mountSwarm(h.client, <ActionDock />);
    await act(async () => { await view.ctx.selectTask(t2.task.id); });
    await waitFor(() => expect(view.ctx.activeTaskId).toBe(t2.task.id));
    await act(async () => { await view.ctx.selectTask(t1.taskId); });
    await waitFor(() => expect(view.ctx.snapshot?.task.id).toBe(t1.taskId));

    expect(view.ctx.boardEvents.some((e) => e.seq === batch.seq)).toBe(false);
    expect(view.ctx.boardEvents.some((e) => e.seq === proposal.gateSeq)).toBe(false);
    expect(attentionGates(view.ctx.snapshot?.attention).filter((e) => e.lane === 'talent').map((e) => e.id)).toEqual([batch.seq, proposal.gateSeq]);

    const dock = await screen.findByTestId('composer-action-dock');
    expect(dock).toHaveTextContent('待确认2');
    expect(within(dock).getByTestId('action-dock-top-title')).toHaveTextContent(`画像变更提议：${ASTRA_KEY}`);

    await act(async () => { await h.proposeStaffing(t1.taskId, '增补独立验证', [makeRow('独立验证', '复测核心路径', SOL_MODEL)]); });
    await waitFor(() => expect(screen.getByTestId('composer-action-dock')).toHaveTextContent('待你处理1'));

    fireEvent.click(within(screen.getByTestId('composer-action-dock')).getByRole('button', { name: '展开' }));
    const proposalCard = await screen.findByTestId(`profile-proposal-dock-${proposal.gateSeq}`);
    const batchCard = await screen.findByTestId(`field-record-batch-dock-${batch.seq}`);
    expect(proposalCard).toHaveTextContent('跨分页保留的画像观察');
    expect(batchCard).toHaveTextContent('跨分页待确认批量草稿');

    fireEvent.click(within(proposalCard).getByRole('button', { name: '批准变更' }));
    await waitFor(() => expect(screen.queryByTestId(`profile-proposal-dock-${proposal.gateSeq}`)).not.toBeInTheDocument());

    fireEvent.click(within(batchCard).getByRole('button', { name: '全部确认写入' }));
    await waitFor(() => expect(screen.queryByTestId(`field-record-batch-dock-${batch.seq}`)).not.toBeInTheDocument());
    expect(attentionGates(view.ctx.snapshot?.attention).filter((e) => e.lane === 'talent')).toEqual([]);
  });

  it('rejects stale field_record_batch confirmation via expectedDrafts on unseen new draft or overwritten summary, refreshes card, and succeeds on re-confirm', async () => {
    const h = createKernelTestHarness({ withTempDir: true });
    const { taskId, leadId } = await setupTaskWithMembers(h, { permission: 'auto_edit', withSecondMember: true });
    const first = await leadMcp<{ seq: BoardSeq }>(h, taskId, leadId, 'submit_field_records', { records: [{ seatHandle: '后端开发', summary: '第一条原始草稿摘要' }] });

    let suppressBoardUpdated = false;
    const controlledClient = filterEvents(wrapKernelClient(h.client).client, (e) => (e === 'board/updated' || e === 'attention/updated') && suppressBoardUpdated);
    render(<SwarmProvider injectedClient={controlledClient}><ActionDock /></SwarmProvider>);

    const dock = await screen.findByTestId('composer-action-dock');
    fireEvent.click(within(dock).getByRole('button', { name: '展开' }));
    const batchCard = await screen.findByTestId(`field-record-batch-dock-${first.seq}`);
    expect(batchCard).toHaveTextContent('第一条原始草稿摘要');
    expect(batchCard).not.toHaveTextContent('主控后来追加的草稿');

    suppressBoardUpdated = true;
    await leadMcp(h, taskId, leadId, 'submit_field_records', { records: [{ seatHandle: '方案设计', summary: '主控后来追加的草稿' }] });
    fireEvent.click(within(batchCard).getByRole('button', { name: '全部确认写入' }));
    expect((await within(batchCard).findByRole('alert')).textContent).toMatch(/草稿集合已变化|已变化/);
    expect(h.store.talent.fieldRecordsFiltered({ status: 'confirmed', taskId })).toHaveLength(0);
    await waitFor(() => expect(batchCard).toHaveTextContent('主控后来追加的草稿'));

    await leadMcp(h, taskId, leadId, 'submit_field_records', { records: [{ seatHandle: '后端开发', summary: '主控悄悄改写后的草稿摘要' }] });
    fireEvent.click(within(batchCard).getByRole('button', { name: '全部确认写入' }));
    await waitFor(() => expect(within(batchCard).getByRole('alert').textContent).toMatch(/草稿内容已变化|已变化/));
    expect(h.store.talent.fieldRecordsFiltered({ status: 'confirmed', taskId })).toHaveLength(0);
    await waitFor(() => expect(batchCard).toHaveTextContent('主控悄悄改写后的草稿摘要'));

    suppressBoardUpdated = false;
    fireEvent.click(within(batchCard).getByRole('button', { name: '全部确认写入' }));
    await waitFor(() => expect(screen.queryByTestId('composer-action-dock')).not.toBeInTheDocument());

    const confirmedRecords = h.store.talent.fieldRecordsFiltered({ status: 'confirmed', taskId });
    expect(confirmedRecords).toHaveLength(2);
    expect(confirmedRecords.map((r) => r.summary)).toEqual(expect.arrayContaining(['主控悄悄改写后的草稿摘要', '主控后来追加的草稿']));
  });
});
