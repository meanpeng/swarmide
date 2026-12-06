import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { BoardSeq, FieldRecordId, ModelRef, SeatId, StaffingRow, TaskId } from '@swarmide/shared';
import {
  createKernelTestHarness,
  withRpcOverrides,
  wrapKernelClient,
  type KernelTestHarness,
} from '../test/kernelTestHarness';
import { ActionDock } from '../components/ActionDock';
import { SwarmProvider, useSwarm, useSwarmActions, type SwarmActions, type SwarmContextValue } from './SwarmContext';

const LEAD_MODEL: ModelRef = { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' };
const DEV_MODEL: ModelRef = { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' };
const DESIGN_MODEL: ModelRef = { backend: 'antigravity', modelId: 'gemini-4-neon-high', effort: 'high' };

beforeEach(() => {
  cleanup();
  window.localStorage.clear();
});

async function setupTaskWithMembers(
  h: KernelTestHarness,
  opts: { title?: string; permission?: 'auto_edit' | 'full_access'; withSecondMember?: boolean } = {},
): Promise<{ taskId: TaskId; leadId: SeatId; devId: SeatId; designId: SeatId | null }> {
  const created = await h.client.call('task/create', {
    title: opts.title ?? '模型简历测试任务',
    projectDir: h.tempDir,
    lead: LEAD_MODEL,
    permission: opts.permission ?? 'auto_edit',
  });
  const taskId = created.task.id;
  const leadId = created.task.leadSeatId;
  const existingDev = h.store.seatByHandle(taskId, '后端开发');
  const existingDesign = h.store.seatByHandle(taskId, '方案设计');
  const rows: StaffingRow[] = [
    ...(!existingDev
      ? [{
          handle: '后端开发',
          charter: { responsibility: '实现核心逻辑并补充单测', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
          model: DEV_MODEL,
          permission: 'read_only' as const,
          access: 'read' as const,
          checks: [],
          candidateId: null,
        }]
      : []),
    ...(opts.withSecondMember && !existingDesign
      ? [{
          handle: '方案设计',
          charter: { responsibility: '整理交互方案与权衡', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
          model: DESIGN_MODEL,
          permission: 'read_only' as const,
          access: 'read' as const,
          checks: [],
          candidateId: null,
        }]
      : []),
  ];
  if (rows.length > 0) {
    const proposalSeq = await h.proposeStaffing(taskId, '需要协作成员', rows);
    if ((opts.permission ?? 'auto_edit') !== 'full_access') {
      await h.client.call('staffing/decide', { taskId, proposalSeq, decision: 'approve' });
    }
  }

  const devId = h.store.seatByHandle(taskId, '后端开发')!.id;
  await h.orch.handleMcpTool({ taskId, seatId: devId, role: 'member' }, 'report_done', { summary: '完成后端边界排查与实现方案' });

  let designId: SeatId | null = null;
  if (opts.withSecondMember) {
    designId = h.store.seatByHandle(taskId, '方案设计')!.id;
    await h.orch.handleMcpTool({ taskId, seatId: designId, role: 'member' }, 'report_done', { summary: '完成设计权衡输出' });
  }
  return { taskId, leadId, devId, designId };
}

describe('SwarmStore talent profiles & RPC actions', () => {
  it('loads talentProfiles on bootstrap, syncs on talent/updated, and discards stale profile responses', async () => {
    const h = createKernelTestHarness({ withTempDir: true });
    const { taskId, leadId } = await setupTaskWithMembers(h, { permission: 'full_access' });

    let releaseSlow: (() => void) | null = null;
    let delayNext = false;
    const baseClient = withRpcOverrides(h.client, {
      'talent/profiles': async (res) => {
        if (delayNext) {
          delayNext = false;
          await new Promise<void>((r) => { releaseSlow = r; });
        }
        return res;
      },
    });
    const wrapped = wrapKernelClient(baseClient);

    let ctx!: SwarmContextValue;
    function Probe() { ctx = useSwarm(); return null; }
    const { unmount } = render(<SwarmProvider injectedClient={wrapped.client}><Probe /></SwarmProvider>);

    try {
      await waitFor(() => expect(ctx.loading).toBe(false));
      expect(ctx.talentProfiles).not.toBeNull();
      expect(ctx.talentProfiles?.mirror.state).toBe('synced');
      const initialRecords = ctx.fieldRecords.length;

      // Trigger a slow manual refresh BEFORE kernel writes a new confirmed record
      delayNext = true;
      const slowPromise = ctx.refreshTalentProfiles();
      await waitFor(() => expect(releaseSlow).not.toBeNull());

      // Kernel emits talent/updated after auto-confirming a full_access field record
      await act(async () => {
        await h.orch.handleMcpTool({ taskId, seatId: leadId, role: 'lead' }, 'submit_field_records', {
          records: [{ seatHandle: '后端开发', summary: '逻辑排查稳健，表达清晰' }],
        });
      });

      await waitFor(() => expect(ctx.fieldRecords.length).toBe(initialRecords + 1));
      await waitFor(() => {
        const prof = ctx.talentProfiles?.profiles.find((p) => p.profileKey === 'codex::gpt-6.2-astra');
        expect(prof?.totals.records).toBe(1);
      });

      // Now release the earlier slow refresh; stale response (records=0) must NOT clobber newer state
      releaseSlow!();
      await slowPromise;
      const afterStale = ctx.talentProfiles?.profiles.find((p) => p.profileKey === 'codex::gpt-6.2-astra');
      expect(afterStale?.totals.records).toBe(1);
    } finally {
      unmount();
    }
  });

  it('supports batch decision, user-created lead record, profile detail lookup, revocation, and silent-event fallback', async () => {
    const h = createKernelTestHarness({ withTempDir: true });
    const { taskId, leadId } = await setupTaskWithMembers(h, { permission: 'auto_edit', withSecondMember: true });

    const submitted = await h.orch.handleMcpTool({ taskId, seatId: leadId, role: 'lead' }, 'submit_field_records', {
      records: [
        { seatHandle: '后端开发', summary: '边界推理扎实，问题定位准确' },
        { seatHandle: '方案设计', summary: '方案视角清晰，权衡充分' },
      ],
    }) as { mode: string; seq: BoardSeq; records: Array<{ id: FieldRecordId; seatHandle: string }> };
    expect(submitted.mode).toBe('pending_user_confirmation');

    // Suppress talent/updated to verify fallback refresh path also keeps store synchronized
    const silentClient = {
      call: h.client.call.bind(h.client),
      on: ((event: string, listener: (...args: unknown[]) => void) =>
        event === 'talent/updated' ? () => {} : h.client.on(event as never, listener as never)) as typeof h.client.on,
    };

    let ctx!: SwarmContextValue;
    function Probe() { ctx = useSwarm(); return null; }
    const { unmount } = render(<SwarmProvider injectedClient={silentClient}><Probe /></SwarmProvider>);

    try {
      await waitFor(() => expect(ctx.loading).toBe(false));
      expect(ctx.fieldRecords).toHaveLength(0);

      // Decide batch: confirm 后端开发, ignore 方案设计
      const devRecId = submitted.records.find((r) => r.seatHandle === '后端开发')!.id;
      const designRecId = submitted.records.find((r) => r.seatHandle === '方案设计')!.id;
      const batchRes = await act(async () => ctx.decideFieldRecordBatch({
        taskId,
        gateSeq: submitted.seq,
        items: [
          { recordId: devRecId, action: 'confirm', summary: '边界推理扎实，缺陷定位快' },
          { recordId: designRecId, action: 'ignore' },
        ],
      }));
      expect(batchRes.confirmed).toHaveLength(1);
      expect(batchRes.ignored).toHaveLength(1);
      await waitFor(() => expect(ctx.fieldRecords.some((r) => r.id === devRecId && r.summary === '边界推理扎实，缺陷定位快')).toBe(true));
      expect(ctx.talentProfiles?.profiles.find((p) => p.profileKey === 'codex::gpt-6.2-astra')?.totals.records).toBe(1);

      // User creates an empirical record evaluating the lead seat
      const userRec = await act(async () => ctx.createUserFieldRecord({
        taskId,
        seatId: leadId,
        summary: '任务拆解清晰，派活节奏稳健',
        roleCategory: 'lead',
      }));
      expect(userRec.evaluator).toBe('user');
      await waitFor(() => expect(ctx.fieldRecords.some((r) => r.id === userRec.id)).toBe(true));

      // Fetch full profile detail
      const detail = await ctx.getTalentProfile('codex::gpt-6.2-astra');
      expect(detail.profileKey).toBe('codex::gpt-6.2-astra');
      expect(detail.recentRecords.some((r) => r.id === devRecId)).toBe(true);

      // Revoke the confirmed dev record and verify store & L2 totals update
      const revokeRes = await act(async () => ctx.revokeFieldRecords({ recordIds: [devRecId], reason: '测试撤销' }));
      expect(revokeRes.revoked).toHaveLength(1);
      expect(revokeRes.affectedProfiles).toContain('codex::gpt-6.2-astra');
      await waitFor(() => expect(ctx.fieldRecords.some((r) => r.id === devRecId)).toBe(false));
      expect(ctx.talentProfiles?.profiles.find((p) => p.profileKey === 'codex::gpt-6.2-astra')?.totals.records ?? 0).toBe(0);
    } finally {
      unmount();
    }
  });

  it('approves, rejects, and rolls back L3 profile proposals while keeping talentProfiles synced', async () => {
    const h = createKernelTestHarness({ withTempDir: true });
    const { taskId, leadId } = await setupTaskWithMembers(h, { permission: 'full_access' });

    const sub = await h.orch.handleMcpTool({ taskId, seatId: leadId, role: 'lead' }, 'submit_field_records', {
      records: [{ seatHandle: '后端开发', summary: '复杂边界推理稳健，少遗漏' }],
    }) as { records: Array<{ id: FieldRecordId }> };
    const recId = sub.records[0]!.id;

    // Switch lead to auto_edit to test user approval/rejection workflow on L3 proposals
    await h.client.call('seat/setPermission', { taskId, seatId: leadId, permission: 'auto_edit' });
    const prop1 = await h.orch.handleMcpTool({ taskId, seatId: leadId, role: 'lead' }, 'propose_profile_update', {
      profileKey: 'codex::gpt-6.2-astra',
      rationale: '结合本次实测先记录一条擅长观察',
      ops: [{ op: 'add', kind: 'strengths', text: '复杂边界推理稳健', evidenceRecordIds: [recId] }],
    }) as { gateSeq: BoardSeq };

    let ctx!: SwarmContextValue;
    function Probe() { ctx = useSwarm(); return null; }
    const { unmount } = render(<SwarmProvider injectedClient={h.client}><Probe /></SwarmProvider>);

    try {
      await waitFor(() => expect(ctx.loading).toBe(false));

      // Approve proposal -> rev 1 with 1 observation claim
      const approved = await act(async () => ctx.decideProfileProposal({ taskId, gateSeq: prop1.gateSeq, decision: 'approve' }));
      expect(approved.decision).toBe('approve');
      expect(approved.rev).toBe(1);
      await waitFor(() => {
        const prof = ctx.talentProfiles?.profiles.find((p) => p.profileKey === 'codex::gpt-6.2-astra');
        expect(prof?.latestRev).toBe(1);
        expect(prof?.claims.some((c) => c.text === '复杂边界推理稳健' && c.status === 'observation')).toBe(true);
      });

      // Roll back to rev 0 -> new rev 2 with 0 active claims
      const rolled = await act(async () => ctx.rollbackProfileRevision('codex::gpt-6.2-astra', 0));
      expect(rolled.restoredFromRev).toBe(0);
      expect(rolled.rev).toBe(2);
      await waitFor(() => {
        const prof = ctx.talentProfiles?.profiles.find((p) => p.profileKey === 'codex::gpt-6.2-astra');
        expect(prof?.latestRev).toBe(2);
        expect(prof?.claims.filter((c) => c.status !== 'archived')).toHaveLength(0);
      });

      // Draft another proposal and reject it
      const prop2 = await act(async () => h.orch.handleMcpTool({ taskId, seatId: leadId, role: 'lead' }, 'propose_profile_update', {
        profileKey: 'codex::gpt-6.2-astra',
        rationale: '补充一条待审短板观察',
        ops: [{ op: 'add', kind: 'weaknesses', text: '长文输出偏冗长', evidenceRecordIds: [recId] }],
      })) as { gateSeq: BoardSeq };

      const rejected = await act(async () => ctx.decideProfileProposal({ taskId, gateSeq: prop2.gateSeq, decision: 'reject' }));
      expect(rejected.decision).toBe('reject');
      expect(rejected.rev).toBeNull();
      const detail = await ctx.getTalentProfile('codex::gpt-6.2-astra');
      expect(detail.latestRev).toBe(2);
      expect(detail.claims.some((c) => c.text === '长文输出偏冗长')).toBe(false);
    } finally {
      unmount();
    }
  });

  it('detects roster.md mirror conflict and resolves via import and overwrite', async () => {
    const h = createKernelTestHarness({ withTempDir: true });
    const { taskId, leadId } = await setupTaskWithMembers(h, { permission: 'full_access' });

    await h.orch.handleMcpTool({ taskId, seatId: leadId, role: 'lead' }, 'submit_field_records', {
      records: [{ seatHandle: '后端开发', summary: '原始实测结论文本' }],
    });
    const rosterPath = path.join(h.tempDir!, 'roster.md');
    expect(fs.existsSync(rosterPath)).toBe(true);

    let ctx!: SwarmContextValue;
    function Probe() { ctx = useSwarm(); return null; }
    const { unmount } = render(<SwarmProvider injectedClient={h.client}><Probe /></SwarmProvider>);

    try {
      await waitFor(() => expect(ctx.loading).toBe(false));
      expect(ctx.talentProfiles?.mirror.state).toBe('synced');

      // 1) Hand-edit managed record summary on disk -> next mirror flush detects conflict -> resolve via import
      const beforeDisk = fs.readFileSync(rosterPath, 'utf8');
      expect(beforeDisk).toContain('原始实测结论文本');
      fs.writeFileSync(rosterPath, beforeDisk.replace('原始实测结论文本', '手工润色后的实测结论'), 'utf8');
      h.roster.flushMirror();

      await act(async () => { await ctx.refreshTalentProfiles(); });
      expect(ctx.talentProfiles?.mirror.state).toBe('conflict');

      const imported = await act(async () => ctx.resolveTalentMirrorConflict('import'));
      expect(imported.imported).toBe(1);
      expect(imported.skipped).toEqual([]);
      expect(imported.mirror.state).toBe('synced');
      await waitFor(() => expect(ctx.talentProfiles?.mirror.state).toBe('synced'));
      expect(ctx.fieldRecords.some((r) => r.summary === '手工润色后的实测结论')).toBe(true);

      // 2) Hand-edit profiles managed block (not auto-importable) -> import preserves conflict -> overwrite clears conflict
      const syncedDisk = fs.readFileSync(rosterPath, 'utf8');
      const brokenDisk = syncedDisk.replace(
        '<!-- swarmide:managed:profiles:end -->',
        '- 手工直接改动了受控画像区\n<!-- swarmide:managed:profiles:end -->',
      );
      fs.writeFileSync(rosterPath, brokenDisk, 'utf8');
      h.roster.flushMirror();

      await act(async () => { await ctx.refreshTalentProfiles(); });
      expect(ctx.talentProfiles?.mirror.state).toBe('conflict');

      const failedImport = await act(async () => ctx.resolveTalentMirrorConflict('import'));
      expect(failedImport.imported).toBe(0);
      expect(failedImport.skipped.length).toBeGreaterThan(0);
      expect(failedImport.mirror.state).toBe('conflict');
      await waitFor(() => expect(ctx.talentProfiles?.mirror.message).toBe(failedImport.mirror.message));

      const overwritten = await act(async () => ctx.resolveTalentMirrorConflict('overwrite'));
      expect(overwritten.mirror.state).toBe('synced');
      await waitFor(() => expect(ctx.talentProfiles?.mirror.state).toBe('synced'));
    } finally {
      unmount();
    }
  });
});

describe('ActionDock new talent gate adaptation & regression', () => {
  it('renders pending profile_update_proposal and field_record_batch in ActionDock and resolves both inline', async () => {
    const h = createKernelTestHarness({ withTempDir: true });
    const { taskId, leadId } = await setupTaskWithMembers(h, { permission: 'auto_edit', withSecondMember: true });

    // Create a confirmed record first (via userCreate) so lead can draft a valid L3 proposal
    const confirmedRec = await h.client.call('fieldRecord/userCreate', {
      taskId,
      seatId: h.store.seatByHandle(taskId, '后端开发')!.id,
      summary: '已有确认实测用于支撑画像提议',
    });

    // 1) Pending batch confirmation gate
    const batch = await h.orch.handleMcpTool({ taskId, seatId: leadId, role: 'lead' }, 'submit_field_records', {
      records: [{ seatHandle: '方案设计', summary: '方案权衡清晰，适合多选项探索' }],
    }) as { seq: BoardSeq };

    // 2) Pending L3 profile proposal gate
    const proposal = await h.orch.handleMcpTool({ taskId, seatId: leadId, role: 'lead' }, 'propose_profile_update', {
      profileKey: 'codex::gpt-6.2-astra',
      rationale: '补充一条高把握的工程能力观察',
      ops: [{ op: 'add', kind: 'strengths', text: '接口契约与边界把控严谨', evidenceRecordIds: [confirmedRec.id] }],
    }) as { gateSeq: BoardSeq };

    let actions!: SwarmActions;
    function Probe() { actions = useSwarmActions(); return null; }

    render(
      <SwarmProvider injectedClient={h.client}>
        <Probe />
        <ActionDock />
      </SwarmProvider>,
    );

    const dock = await screen.findByTestId('composer-action-dock');
    // Both are confirmation gates -> label shows 待确认 with count 2; profile proposal ranks above batch record
    expect(dock).toHaveTextContent('待确认2');
    expect(within(dock).getByTestId('action-dock-top-title')).toHaveTextContent('画像变更提议：codex::gpt-6.2-astra');

    // Expand dock and verify both inline cards render
    fireEvent.click(within(dock).getByRole('button', { name: '展开' }));
    const proposalCard = await screen.findByTestId(`profile-proposal-dock-${proposal.gateSeq}`);
    const batchCard = await screen.findByTestId(`field-record-batch-dock-${batch.seq}`);
    expect(proposalCard).toHaveTextContent('接口契约与边界把控严谨');
    expect(batchCard).toHaveTextContent('方案权衡清晰，适合多选项探索');

    // Approve L3 proposal inline
    fireEvent.click(within(proposalCard).getByRole('button', { name: '批准变更' }));
    await waitFor(() => expect(screen.queryByTestId(`profile-proposal-dock-${proposal.gateSeq}`)).not.toBeInTheDocument());
    expect(screen.getByTestId('composer-action-dock')).toHaveTextContent('待确认1');

    // Confirm batch record inline -> dock disappears once empty
    fireEvent.click(within(batchCard).getByRole('button', { name: '全部确认写入' }));
    await waitFor(() => expect(screen.queryByTestId('composer-action-dock')).not.toBeInTheDocument());

    const detail = await actions.getTalentProfile('codex::gpt-6.2-astra');
    expect(detail.claims.some((c) => c.text === '接口契约与边界把控严谨')).toBe(true);
  });

  it('keeps legacy field_record card working and does not inflate blocking 待你处理 count with confirmation gates', async () => {
    const h = createKernelTestHarness({ withTempDir: true });
    const { taskId, leadId } = await setupTaskWithMembers(h, { permission: 'auto_edit' });

    // 1) Add 1 blocking staffing proposal
    await h.proposeStaffing(taskId, '补充 1 位审查官', [{
      handle: '独立审查',
      charter: { responsibility: '只读审查代码', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
      model: { backend: 'codex', modelId: 'gpt-6.2-sol', effort: 'medium' },
      permission: 'read_only',
      access: 'read',
      checks: [],
      candidateId: null,
    }]);

    // 2) Add 1 pending field_record_batch gate
    const batch = await h.orch.handleMcpTool({ taskId, seatId: leadId, role: 'lead' }, 'submit_field_records', {
      records: [{ seatHandle: '后端开发', summary: '单测覆盖完整' }],
    }) as { seq: BoardSeq };

    // 3) Add 1 legacy single field_record gate
    const legacyId = 'fr_legacy_dock_1' as FieldRecordId;
    const legacyRecord = {
      id: legacyId,
      candidateId: 'cand-astra' as never,
      taskId,
      seatHandle: '旧版岗位',
      summary: '旧版单条实测记录待确认',
      metrics: { reviewRounds: 1, blockersRaised: 0, blockersUpheld: 0, wallMinutes: 8, outputTokens: 1200 },
      confirmedByUser: false,
      createdAt: Date.now(),
    };
    h.store.insertFieldRecord(legacyRecord);
    h.store.appendEvent({
      taskId,
      kind: 'gate',
      from: { kind: 'kernel' },
      body: '实测记录待确认',
      payload: { type: 'field_record', record: legacyRecord },
      createdAt: Date.now(),
    });

    render(
      <SwarmProvider injectedClient={h.client}>
        <ActionDock />
      </SwarmProvider>,
    );

    const dock = await screen.findByTestId('composer-action-dock');
    // Blocking count is 1 (staffing_proposal only), matching sidebar/topbar taskTodoCount
    expect(dock).toHaveTextContent('待你处理1');

    fireEvent.click(within(dock).getByRole('button', { name: '展开' }));
    expect(await screen.findByText('招聘计划审批')).toBeInTheDocument();
    expect(await screen.findByTestId(`field-record-batch-dock-${batch.seq}`)).toBeInTheDocument();
    expect(await screen.findByText('旧版单条实测记录待确认')).toBeInTheDocument();
  });

  it('distinguishes add(promote=false) observation vs add(promote=true) direct stable promotion before approval', async () => {
    const h = createKernelTestHarness({ withTempDir: true });
    // Two distinct tasks with confirmed evidence for codex::gpt-6.2-astra so promote=true is allowed
    const t1 = await setupTaskWithMembers(h, { title: '跨任务证据一', permission: 'auto_edit' });
    const rec1 = await h.client.call('fieldRecord/userCreate', {
      taskId: t1.taskId,
      seatId: t1.devId,
      summary: '任务一边界推理稳健',
    });
    const t2 = await setupTaskWithMembers(h, { title: '跨任务证据二', permission: 'auto_edit' });
    const rec2 = await h.client.call('fieldRecord/userCreate', {
      taskId: t2.taskId,
      seatId: t2.devId,
      summary: '任务二边界推理同样稳健',
    });

    const obsProp = await h.orch.handleMcpTool({ taskId: t2.taskId, seatId: t2.leadId, role: 'lead' }, 'propose_profile_update', {
      profileKey: 'codex::gpt-6.2-astra',
      rationale: '同文案同证据对比测试',
      ops: [{ op: 'add', kind: 'strengths', text: '边界推理稳定可靠', evidenceRecordIds: [rec1.id, rec2.id], promote: false }],
    }) as { gateSeq: BoardSeq };

    const stableProp = await h.orch.handleMcpTool({ taskId: t2.taskId, seatId: t2.leadId, role: 'lead' }, 'propose_profile_update', {
      profileKey: 'codex::gpt-6.2-astra',
      rationale: '同文案同证据对比测试',
      ops: [{ op: 'add', kind: 'strengths', text: '边界推理稳定可靠', evidenceRecordIds: [rec1.id, rec2.id], promote: true }],
    }) as { gateSeq: BoardSeq };

    let ctx!: SwarmContextValue;
    function Probe() { ctx = useSwarm(); return null; }

    render(
      <SwarmProvider injectedClient={h.client}>
        <Probe />
        <ActionDock />
      </SwarmProvider>,
    );

    await waitFor(() => expect(ctx.loading).toBe(false));
    await act(async () => { await ctx.selectTask(t2.taskId); });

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

    // Confirm one record so lead can create a valid pending L3 proposal
    const confirmed = await h.client.call('fieldRecord/userCreate', {
      taskId: t1.taskId,
      seatId: t1.devId,
      summary: '跨分页测试支撑实测',
    });

    const batch = await h.orch.handleMcpTool({ taskId: t1.taskId, seatId: t1.leadId, role: 'lead' }, 'submit_field_records', {
      records: [{ seatHandle: '方案设计', summary: '跨分页待确认批量草稿' }],
    }) as { seq: BoardSeq };

    const proposal = await h.orch.handleMcpTool({ taskId: t1.taskId, seatId: t1.leadId, role: 'lead' }, 'propose_profile_update', {
      profileKey: 'codex::gpt-6.2-astra',
      rationale: '跨分页待审画像提议',
      ops: [{ op: 'add', kind: 'strengths', text: '跨分页保留的画像观察', evidenceRecordIds: [confirmed.id] }],
    }) as { gateSeq: BoardSeq };

    // Push >200 ordinary board events so both talent gates fall outside board/page(limit=200)
    const baseAt = Date.now();
    h.store.tx(() => {
      for (let i = 0; i < 210; i++) {
        h.store.appendEvent({
          taskId: t1.taskId,
          kind: 'user_message',
          from: { kind: 'user' },
          body: `普通看板消息 ${i}`,
          createdAt: baseAt + i,
        });
      }
    });

    const t2 = await h.client.call('task/create', {
      title: '切换目标任务',
      projectDir: null,
      lead: LEAD_MODEL,
      permission: 'auto_edit',
    });

    let ctx!: SwarmContextValue;
    function Probe() { ctx = useSwarm(); return null; }

    render(
      <SwarmProvider injectedClient={h.client}>
        <Probe />
        <ActionDock />
      </SwarmProvider>,
    );

    await waitFor(() => expect(ctx.loading).toBe(false));
    // Switch away to t2 and switch back to t1 (simulating task switch / reopen)
    await act(async () => { await ctx.selectTask(t2.task.id); });
    await waitFor(() => expect(ctx.activeTaskId).toBe(t2.task.id));
    await act(async () => { await ctx.selectTask(t1.taskId); });
    await waitFor(() => expect(ctx.snapshot?.task.id).toBe(t1.taskId));

    // Confirm both gates truly fell outside the latest 200 boardEvents, yet were recovered via pendingTalentGates
    expect(ctx.boardEvents.some((e) => e.seq === batch.seq)).toBe(false);
    expect(ctx.boardEvents.some((e) => e.seq === proposal.gateSeq)).toBe(false);
    expect(ctx.snapshot?.pendingTalentGates?.map((e) => e.seq)).toEqual([batch.seq, proposal.gateSeq]);

    const dock = await screen.findByTestId('composer-action-dock');
    expect(dock).toHaveTextContent('待确认2');
    expect(within(dock).getByTestId('action-dock-top-title')).toHaveTextContent('画像变更提议：codex::gpt-6.2-astra');

    // Add 1 blocking staffing proposal -> blocking count must remain 1 (independent of the 2 talent gates)
    await act(async () => {
      await h.proposeStaffing(t1.taskId, '增补独立验证', [{
        handle: '独立验证',
        charter: { responsibility: '复测核心路径', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
        model: { backend: 'codex', modelId: 'gpt-6.2-sol', effort: 'medium' },
        permission: 'read_only',
        access: 'read',
        checks: [],
        candidateId: null,
      }]);
    });
    await waitFor(() => expect(screen.getByTestId('composer-action-dock')).toHaveTextContent('待你处理1'));

    // Expand and resolve both cross-page talent gates cleanly
    fireEvent.click(within(screen.getByTestId('composer-action-dock')).getByRole('button', { name: '展开' }));
    const proposalCard = await screen.findByTestId(`profile-proposal-dock-${proposal.gateSeq}`);
    const batchCard = await screen.findByTestId(`field-record-batch-dock-${batch.seq}`);
    expect(proposalCard).toHaveTextContent('跨分页保留的画像观察');
    expect(batchCard).toHaveTextContent('跨分页待确认批量草稿');

    fireEvent.click(within(proposalCard).getByRole('button', { name: '批准变更' }));
    await waitFor(() => expect(screen.queryByTestId(`profile-proposal-dock-${proposal.gateSeq}`)).not.toBeInTheDocument());

    fireEvent.click(within(batchCard).getByRole('button', { name: '全部确认写入' }));
    await waitFor(() => expect(screen.queryByTestId(`field-record-batch-dock-${batch.seq}`)).not.toBeInTheDocument());
    expect(ctx.snapshot?.pendingTalentGates).toEqual([]);
  });

  it('rejects stale field_record_batch confirmation via expectedDrafts on unseen new draft or overwritten summary, refreshes card, and succeeds on re-confirm', async () => {
    const h = createKernelTestHarness({ withTempDir: true });
    const { taskId, leadId } = await setupTaskWithMembers(h, { permission: 'auto_edit', withSecondMember: true });

    const first = await h.orch.handleMcpTool({ taskId, seatId: leadId, role: 'lead' }, 'submit_field_records', {
      records: [{ seatHandle: '后端开发', summary: '第一条原始草稿摘要' }],
    }) as { seq: BoardSeq; records: Array<{ id: FieldRecordId }> };

    // Client wrapper that can pause board/updated delivery to reproduce stale card state
    let suppressBoardUpdated = false;
    const baseWrapped = wrapKernelClient(h.client);
    const controlledClient = {
      call: baseWrapped.client.call.bind(baseWrapped.client),
      on: ((event: string, listener: (...args: unknown[]) => void) =>
        baseWrapped.client.on(event as never, ((...args: unknown[]) => {
          if (event === 'board/updated' && suppressBoardUpdated) return;
          listener(...args);
        }) as never)) as typeof baseWrapped.client.on,
    };

    render(
      <SwarmProvider injectedClient={controlledClient}>
        <ActionDock />
      </SwarmProvider>,
    );

    const dock = await screen.findByTestId('composer-action-dock');
    fireEvent.click(within(dock).getByRole('button', { name: '展开' }));
    const batchCard = await screen.findByTestId(`field-record-batch-dock-${first.seq}`);
    expect(batchCard).toHaveTextContent('第一条原始草稿摘要');
    expect(batchCard).not.toHaveTextContent('主控后来追加的草稿');

    // 1) Delay board/updated while lead appends a second draft into the SAME pending gateSeq
    suppressBoardUpdated = true;
    await h.orch.handleMcpTool({ taskId, seatId: leadId, role: 'lead' }, 'submit_field_records', {
      records: [{ seatHandle: '方案设计', summary: '主控后来追加的草稿' }],
    });

    // Click confirm on the stale 1-record card -> kernel must reject with conflict and confirm 0 records
    fireEvent.click(within(batchCard).getByRole('button', { name: '全部确认写入' }));
    const alert = await within(batchCard).findByRole('alert');
    expect(alert.textContent).toMatch(/草稿集合已变化|已变化/);
    expect(h.store.fieldRecordsFiltered({ status: 'confirmed', taskId })).toHaveLength(0);
    // Card refreshed via refreshActiveSnapshot and now shows both records
    await waitFor(() => expect(batchCard).toHaveTextContent('主控后来追加的草稿'));

    // 2) While board/updated is still delayed, lead rewrites the first draft's summary in place
    await h.orch.handleMcpTool({ taskId, seatId: leadId, role: 'lead' }, 'submit_field_records', {
      records: [{ seatHandle: '后端开发', summary: '主控悄悄改写后的草稿摘要' }],
    });
    fireEvent.click(within(batchCard).getByRole('button', { name: '全部确认写入' }));
    await waitFor(() => expect(within(batchCard).getByRole('alert').textContent).toMatch(/草稿内容已变化|已变化/));
    expect(h.store.fieldRecordsFiltered({ status: 'confirmed', taskId })).toHaveLength(0);
    await waitFor(() => expect(batchCard).toHaveTextContent('主控悄悄改写后的草稿摘要'));

    // 3) Re-enable board/updated and re-confirm after seeing the refreshed records -> succeeds!
    suppressBoardUpdated = false;
    fireEvent.click(within(batchCard).getByRole('button', { name: '全部确认写入' }));
    await waitFor(() => expect(screen.queryByTestId('composer-action-dock')).not.toBeInTheDocument());

    const confirmedRecords = h.store.fieldRecordsFiltered({ status: 'confirmed', taskId });
    expect(confirmedRecords).toHaveLength(2);
    expect(confirmedRecords.some((r) => r.summary === '主控悄悄改写后的草稿摘要')).toBe(true);
    expect(confirmedRecords.some((r) => r.summary === '主控后来追加的草稿')).toBe(true);
  });
});
