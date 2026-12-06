import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { BoardSeq, FieldRecord, FieldRecordId, ModelProfileSummary, SeatId, TaskId } from '@swarmide/shared';
import { createKernelTestHarness, withRpcOverrides, type KernelTestHarness } from '../../test/kernelTestHarness';
import { RolesView } from '../RolesView';
import { formatRatio, medianActiveMinutes, summarizeSlices } from './talentShared';
import {
  createSwarmProbe,
  fillSystemEvents,
  leadActor,
  makeFieldRecord,
  postSeatTurnMessage,
  renderWithSwarm,
  scopeIds,
  setupTalentTask,
  submitFieldRecords,
} from '../../test/componentTestHelpers';

const ASTRA = 'codex::gpt-6.2-astra';

beforeEach(() => {
  cleanup();
  window.localStorage.clear();
});

async function approveProposal(h: KernelTestHarness, taskId: TaskId, leadId: SeatId, ops: unknown[], rationale = '基于实测补充画像') {
  const p = await h.orch.handleMcpTool(leadActor(taskId, leadId), 'propose_profile_update', { profileKey: ASTRA, rationale, ops }) as { gateSeq: BoardSeq; status?: string };
  if (p.status !== 'auto_approved') {
    await h.client.call('talent/decideProfileProposal', { taskId, gateSeq: p.gateSeq, decision: 'approve' });
  }
}

const makeSyntheticProfile = (over: Partial<ModelProfileSummary> = {}): ModelProfileSummary => ({
  profileKey: ASTRA, backend: 'codex', canonicalModelId: 'gpt-6.2-astra', confidence: 'medium',
  totals: { records: 4, distinctTasks: 3, distinctProjects: 2, mixedExcluded: 1 },
  slices: [{
    effort: 'high', roleCategory: 'review', records: 4, distinctTasks: 3, mixedExcluded: 1, deliveries: 3,
    firstPassDeliveries: 2, reworkDeliveries: 3, qualityReworkRounds: 1, blockersRaised: 6, blockersUpheld: 4,
    blockersWaived: 2, verdictsGiven: 5, activeWorkMinutes: 95,
  }],
  claims: [],
  prior: { name: 'GPT-6.2-Astra', strengths: '后端系统工程', weaknesses: '审查偏细' },
  latestRev: 4, updatedAt: Date.now(),
  ...over,
});

describe('talentShared metrics', () => {
  it('uses waived-excluded denominators and reports 样本不足 instead of 0%', () => {
    const head = summarizeSlices([{
      effort: 'high', roleCategory: 'review', records: 2, distinctTasks: 2, mixedExcluded: 1, deliveries: 0,
      firstPassDeliveries: 0, reworkDeliveries: 0, qualityReworkRounds: 0, blockersRaised: 5, blockersUpheld: 3,
      blockersWaived: 1, verdictsGiven: 4, activeWorkMinutes: 42,
    }]);
    expect(formatRatio(head.firstPass)).toBe('样本不足');
    expect(formatRatio(head.blockersUpheld)).toBe('3/4（75%）');
    expect(head.blockersWaived).toBe(1);
    expect(head.mixedExcluded).toBe(1);
  });
});

describe('RolesView layered model résumé', () => {
  it('degrades to the original candidate grid when no profile has field data', async () => {
    const h = createKernelTestHarness({ withTempDir: true });
    await setupTalentTask(h, 'auto_edit');
    renderWithSwarm(h.client, <RolesView />);
    const grid = await screen.findByTestId('roles-talent-grid');
    await waitFor(() => expect(grid).toHaveTextContent('人才库候选模型 (6)'));
    expect(screen.queryByTestId('roles-model-profiles')).not.toBeInTheDocument();
    expect(screen.getByTestId('roles-field-records')).toHaveTextContent('暂无已确认的实测记录');
  });

  it('shows L2 capsules, traceable L3 claims, folded prior, slice detail, revision rollback and L1 revoke', async () => {
    const h = createKernelTestHarness({ withTempDir: true });
    const { taskId, leadId } = await setupTalentTask(h, 'full_access');
    const sub = await submitFieldRecords(h, taskId, leadId, [{ seatHandle: '后端开发', summary: '复杂边界推理稳健，少遗漏' }]);
    const recId = sub.records[0]!.id;
    await approveProposal(h, taskId, leadId, [{ op: 'add', kind: 'strengths', text: '复杂边界推理稳健', evidenceRecordIds: [recId] }]);
    await approveProposal(h, taskId, leadId, [{ op: 'add', kind: 'cautions', text: '长文输出偏冗长', evidenceRecordIds: [recId] }]);

    renderWithSwarm(h.client, <RolesView />);
    const cardEl = await screen.findByTestId(`model-profile-${ASTRA}`);
    const card = scopeIds(cardEl);
    expect(within(cardEl).getByText('GPT-6.2-Astra')).toBeInTheDocument();
    expect(card.get('profile-confidence')).toHaveTextContent('观察积累中');
    expect(card.get('metric-tasks')).toHaveTextContent('1 个任务');
    expect(card.get('metric-blockers')).toHaveTextContent('样本不足');
    expect(card.get('metric-blockers')).not.toHaveTextContent('0%');

    expect(within(cardEl).queryByText(/后端系统工程/)).not.toBeInTheDocument();
    fireEvent.click(card.get('profile-prior-toggle'));
    expect(within(cardEl).getByText(/后端系统工程/)).toBeInTheDocument();
    expect(screen.getByTestId('roles-talent-grid')).toHaveTextContent('尚无实测的候选模型 (5)');

    const observations = card.get('profile-observations');
    const claimEl = within(observations).getByText('复杂边界推理稳健').closest('[data-testid^="profile-claim-"]') as HTMLElement;
    expect(claimEl).toHaveAttribute('data-status', 'observation');
    expect(claimEl).toHaveTextContent('1 个任务 · 1 条证据');
    fireEvent.click(within(claimEl).getByRole('button'));
    expect(within(claimEl).getByTestId(`field-record-item-${recId}`)).toHaveTextContent('复杂边界推理稳健，少遗漏');

    fireEvent.click(card.get(`model-profile-toggle-${ASTRA}`));
    const detail = scopeIds(await card.find(`model-profile-detail-${ASTRA}`));
    const sliceTable = await detail.find('profile-slice-table');
    expect(sliceTable).toHaveTextContent('审查');
    expect(sliceTable).toHaveTextContent('1 / 1');
    expect(detail.get('profile-revision-2')).toHaveTextContent('当前');
    expect(detail.get('profile-revision-0')).toHaveTextContent('初始状态');
    fireEvent.click(detail.get('profile-rollback-1'));
    fireEvent.click(detail.get('profile-rollback-confirm-1'));
    expect(await detail.find('profile-rollback-feedback')).toHaveTextContent('已回滚到 r1 的画像内容，并生成新版本 r3');
    await waitFor(() => expect(card.get('profile-revision-3')).toHaveTextContent('当前'));
    await waitFor(() => expect(within(cardEl).queryByText('长文输出偏冗长')).not.toBeInTheDocument());
    expect(h.store.latestRevision(ASTRA)).toBe(3);

    const history = screen.getByTestId('roles-field-records');
    const item = within(history).getByTestId(`field-record-item-${recId}`);
    expect(item).toHaveTextContent('主控评价');
    fireEvent.click(within(item).getByTestId(`field-record-revoke-${recId}`));
    await waitFor(() => expect(history).toHaveTextContent('历史实测记录 (0)'));
    expect(h.store.fieldRecord(recId)?.status).toBe('revoked');
    await waitFor(() => expect(within(screen.getByTestId(`model-profile-${ASTRA}`)).getByTestId('metric-tasks')).toHaveTextContent('样本不足'));
  });

  it('renders stable/stale claims with scope tags, waived blockers and mixed-switch exclusions', async () => {
    const h = createKernelTestHarness({ withTempDir: true });
    await setupTalentTask(h, 'auto_edit');
    const now = Date.now();
    const synthetic = makeSyntheticProfile({
      claims: [
        { id: 'c1', profileKey: ASTRA, kind: 'strengths', text: '审查抓真 bug 精准', status: 'stable', evidenceRecordIds: [], distinctTasks: 3, scopeNote: '跨项目验证', lastEvidenceAt: now, createdAt: now, updatedAt: now },
        { id: 'c2', profileKey: ASTRA, kind: 'weaknesses', text: '报告偏长', status: 'stale', evidenceRecordIds: [], distinctTasks: 2, scopeNote: '单项目验证', lastEvidenceAt: now - 100 * 86_400_000, createdAt: now, updatedAt: now },
        { id: 'c3', profileKey: ASTRA, kind: 'cautions', text: '已归档条款', status: 'archived', evidenceRecordIds: [], distinctTasks: 1, scopeNote: null, lastEvidenceAt: null, createdAt: now, updatedAt: now },
      ],
      updatedAt: now,
    });
    const client = withRpcOverrides(h.client, { 'talent/profiles': (res) => ({ ...res, profiles: [synthetic] }) });

    renderWithSwarm(client, <RolesView />);
    const cardEl = await screen.findByTestId(`model-profile-${ASTRA}`);
    const card = scopeIds(cardEl);
    expect(card.get('profile-confidence')).toHaveTextContent('已验证');
    expect(card.get('metric-first-pass')).toHaveTextContent('2/3（67%）');
    expect(card.get('metric-blockers')).toHaveTextContent('4/4（100%）');
    expect(card.get('metric-blockers')).toHaveTextContent('另有豁免 2 条');
    expect(cardEl).toHaveTextContent('1 次交付因中途换模型或历史记录归属不清');

    const stable = card.get('profile-claim-c1');
    expect(stable).toHaveTextContent('跨项目验证');
    const stale = card.get('profile-claim-c2');
    expect(stale).toHaveTextContent('已过时');
    expect(card.get('profile-stale-claims')).toContainElement(stale);
    expect(stale).toHaveTextContent('单项目验证');
    expect(card.query('profile-observations')).not.toBeInTheDocument();
    expect(within(cardEl).queryByText('已归档条款')).not.toBeInTheDocument();
    expect(cardEl).toHaveTextContent('1 条已归档画像未显示');
  });
});

describe('RolesView user evaluation & mirror conflict', () => {
  it('lets the user evaluate the lead from 人才库 and from 任务在岗总览, with idempotent duplicate feedback', async () => {
    const h = createKernelTestHarness({ withTempDir: true });
    const { taskId, leadId, leadHandle } = await setupTalentTask(h, 'auto_edit');
    const leadSeg = postSeatTurnMessage(h, taskId, leadId);
    postSeatTurnMessage(h, taskId, h.store.seatByHandle(taskId, '后端开发')!.id);
    renderWithSwarm(h.client, <RolesView />);

    fireEvent.click(await screen.findByTestId('talent-open-user-eval'));
    const form = await screen.findByTestId('user-field-record-form');
    expect(within(form).getByTestId('user-field-record-seat')).toHaveValue(leadId);
    expect(within(form).getByTestId('user-field-record-category')).toHaveValue('lead');
    fireEvent.change(within(form).getByTestId('user-field-record-summary'), { target: { value: '拆解清晰，派活节奏稳' } });
    fireEvent.click(within(form).getByTestId('user-field-record-submit'));

    expect(await within(form).findByTestId('user-field-record-result')).toHaveTextContent(`已记录你对 @${leadHandle}`);
    const userRecords = h.store.fieldRecordsFiltered({ status: 'confirmed', taskId }).filter((r) => r.evaluator === 'user');
    expect(userRecords).toHaveLength(1);
    expect(userRecords[0]).toMatchObject({ seatId: leadId, roleCategory: 'lead', summary: '拆解清晰，派活节奏稳', segmentId: leadSeg.id, effort: leadSeg.effort });
    await waitFor(() => expect(within(screen.getByTestId('roles-field-records')).getByTestId(`field-record-item-${userRecords[0]!.id}`)).toHaveTextContent('用户评价'));
    await screen.findByTestId('model-profile-claude-code::claude-opus-5-5');

    fireEvent.change(within(form).getByTestId('user-field-record-summary'), { target: { value: '拆解清晰，派活节奏稳' } });
    fireEvent.click(within(form).getByTestId('user-field-record-submit'));
    await waitFor(() => expect(within(form).getByTestId('user-field-record-result')).toHaveTextContent('已经记录过'));
    expect(h.store.fieldRecordsFiltered({ status: 'confirmed', taskId }).filter((r) => r.evaluator === 'user')).toHaveLength(1);

    await userEvent.setup().click(screen.getByRole('tab', { name: '任务在岗总览' }));
    fireEvent.click(await screen.findByTestId('active-open-user-eval'));
    const activeForm = await screen.findByTestId('user-field-record-form');
    const devSeatId = h.store.seatByHandle(taskId, '后端开发')!.id;
    fireEvent.change(within(activeForm).getByTestId('user-field-record-seat'), { target: { value: devSeatId } });
    expect(within(activeForm).getByTestId('user-field-record-category')).toHaveValue('impl');
  });

  it('shows the roster.md conflict banner and resolves via import, then overwrite', async () => {
    const h = createKernelTestHarness({ withTempDir: true });
    const { taskId, leadId } = await setupTalentTask(h, 'full_access');
    await submitFieldRecords(h, taskId, leadId, [{ seatHandle: '后端开发', summary: '原始实测结论文本' }]);
    const rosterPath = path.join(h.tempDir!, 'roster.md');

    const { ref, Probe } = createSwarmProbe();
    renderWithSwarm(h.client, <><Probe /><RolesView /></>);
    await waitFor(() => expect(ref.current?.talentProfiles?.mirror.state).toBe('synced'));
    expect(screen.queryByTestId('talent-mirror-banner')).not.toBeInTheDocument();

    fs.writeFileSync(rosterPath, fs.readFileSync(rosterPath, 'utf8').replace('原始实测结论文本', '手工润色后的结论'), 'utf8');
    h.roster.flushMirror();
    await act(async () => { await ref.current!.refreshTalentProfiles(); });
    const banner = await screen.findByTestId('talent-mirror-banner');
    expect(banner).toHaveAttribute('data-state', 'conflict');
    fireEvent.click(within(banner).getByTestId('talent-mirror-import'));
    await waitFor(() => expect(screen.getByTestId('talent-mirror-feedback')).toHaveTextContent('已导入 1 条手工修改'));
    await waitFor(() => expect(screen.getByTestId('talent-mirror-banner')).toHaveAttribute('data-state', 'synced'));
    await waitFor(() => expect(screen.getByTestId('roles-field-records')).toHaveTextContent('手工润色后的结论'));

    const synced = fs.readFileSync(rosterPath, 'utf8');
    fs.writeFileSync(rosterPath, synced.replace('<!-- swarmide:managed:profiles:end -->', '- 手工改动\n<!-- swarmide:managed:profiles:end -->'), 'utf8');
    h.roster.flushMirror();
    await act(async () => { await ref.current!.refreshTalentProfiles(); });
    await waitFor(() => expect(screen.getByTestId('talent-mirror-banner')).toHaveAttribute('data-state', 'conflict'));
    fireEvent.click(screen.getByTestId('talent-mirror-import'));
    await waitFor(() => expect(screen.getByTestId('talent-mirror-feedback')).toHaveTextContent('仍有冲突'));
    fireEvent.click(screen.getByTestId('talent-mirror-overwrite'));
    await waitFor(() => expect(screen.getByTestId('talent-mirror-feedback')).toHaveTextContent('已用数据库内容重建'));
    await waitFor(() => expect(ref.current?.talentProfiles?.mirror.state).toBe('synced'));
    expect(fs.readFileSync(rosterPath, 'utf8')).not.toContain('- 手工改动');
  });
});

describe('Round-1 review regressions (RolesView)', () => {
  it.each([
    ['effort-only switch', 'gpt-6.2-astra', 'GPT-6.2-Astra（中等） 还没有可评价的执行记录', 0],
    ['model switch across older pages', 'gpt-6.2-sol', 'GPT-6.2-Sol（中等）', 210],
  ] as const)('previews and binds the real segment after %s', async (_label, nextModelId, expectedHint, fillerCount) => {
    const h = createKernelTestHarness({ withTempDir: true });
    const { taskId } = await setupTalentTask(h, 'auto_edit');
    const devId = h.store.seatByHandle(taskId, '后端开发')!.id;
    const segA = postSeatTurnMessage(h, taskId, devId);
    await h.client.call('seat/setModel', { taskId, seatId: devId, model: { backend: 'codex', modelId: nextModelId, effort: 'medium' } });
    if (fillerCount > 0) fillSystemEvents(h, taskId, fillerCount);
    else expect(h.store.segmentsOfSeat(taskId, devId).length).toBeGreaterThan(1);

    renderWithSwarm(h.client, <RolesView />);
    fireEvent.click(await screen.findByTestId('talent-open-user-eval'));
    const form = await screen.findByTestId('user-field-record-form');
    if (fillerCount === 0) {
      expect(await within(form).findByTestId('user-field-record-no-segment')).toBeInTheDocument();
      fireEvent.change(within(form).getByTestId('user-field-record-summary'), { target: { value: '边界推理扎实' } });
      expect(within(form).getByTestId('user-field-record-submit')).toBeDisabled();
    }

    fireEvent.change(within(form).getByTestId('user-field-record-seat'), { target: { value: devId } });
    await waitFor(() => expect(within(form).getByTestId('user-field-record-segment')).toHaveValue(segA.id));
    expect(within(form).getByTestId('user-field-record-target')).toHaveTextContent('评价将写入 GPT-6.2-Astra（高） 执行段');
    expect(within(form).getByTestId('user-field-record-current-hint')).toHaveTextContent(expectedHint);
    if (fillerCount > 0) fireEvent.change(within(form).getByTestId('user-field-record-summary'), { target: { value: '边界推理扎实' } });
    fireEvent.click(within(form).getByTestId('user-field-record-submit'));
    expect(await within(form).findByTestId('user-field-record-result')).toHaveTextContent('在 GPT-6.2-Astra（高） 执行段上');
    const userRec = h.store.fieldRecordsFiltered({ status: 'confirmed', taskId }).find((r) => r.evaluator === 'user')!;
    expect(userRec).toMatchObject({ segmentId: segA.id, profileKey: ASTRA, modelId: 'gpt-6.2-astra', effort: 'high' });
  });

  it('keeps the input and reports a revoked duplicate instead of claiming success', async () => {
    const h = createKernelTestHarness({ withTempDir: true });
    const { taskId, leadId } = await setupTalentTask(h, 'auto_edit');
    postSeatTurnMessage(h, taskId, leadId);
    renderWithSwarm(h.client, <RolesView />);
    fireEvent.click(await screen.findByTestId('talent-open-user-eval'));
    const form = await screen.findByTestId('user-field-record-form');
    fireEvent.change(within(form).getByTestId('user-field-record-summary'), { target: { value: '派活节奏稳' } });
    fireEvent.click(within(form).getByTestId('user-field-record-submit'));
    await waitFor(() => expect(within(form).getByTestId('user-field-record-result')).toHaveTextContent('已记录你对'));
    const rec = h.store.fieldRecordsFiltered({ status: 'confirmed' }).find((r) => r.evaluator === 'user')!;

    const history = screen.getByTestId('roles-field-records');
    fireEvent.click(await within(history).findByTestId(`field-record-revoke-${rec.id}`));
    await waitFor(() => expect(h.store.fieldRecord(rec.id)?.status).toBe('revoked'));

    fireEvent.change(within(form).getByTestId('user-field-record-summary'), { target: { value: '派活节奏稳' } });
    fireEvent.click(within(form).getByTestId('user-field-record-submit'));
    await waitFor(() => expect(within(form).getByTestId('user-field-record-result')).toHaveTextContent('此前已撤销'));
    expect(within(form).getByTestId('user-field-record-result')).toHaveAttribute('role', 'alert');
    expect(within(form).getByTestId('user-field-record-summary')).toHaveValue('派活节奏稳');
    expect(h.store.fieldRecordsFiltered({ status: 'all' }).filter((r) => r.evaluator === 'user')).toHaveLength(1);
  });

  it('shows hand-written roster.md legacy rows read-only while SQLite legacy rows stay revocable', async () => {
    const h = createKernelTestHarness({ withTempDir: true });
    const { taskId, leadId } = await setupTalentTask(h, 'full_access');
    const sub = await submitFieldRecords(h, taskId, leadId, [{ seatHandle: '后端开发', summary: '数据库里的旧口径记录' }]);
    const dbLegacyId = sub.records[0]!.id;
    h.store.updateFieldRecord(dbLegacyId, { attributionQuality: 'legacy' });
    const rosterPath = path.join(h.tempDir!, 'roster.md');
    fs.appendFileSync(rosterPath, '\n## 实测记录\n\n- 2026-01-02 | 旧任务 | 老岗位 | gpt-6.2-astra（high） | 手写的旧版实测结论\n', 'utf8');

    renderWithSwarm(h.client, <RolesView />);
    const history = await screen.findByTestId('roles-field-records');
    const legacyRow = await within(history).findByText('手写的旧版实测结论');
    const rosterItem = legacyRow.closest('[data-testid^="field-record-item-"]') as HTMLElement;
    expect(rosterItem).toHaveAttribute('data-readonly', 'true');
    expect(rosterItem).toHaveTextContent('roster.md 手写记录');
    expect(within(rosterItem).queryByRole('button', { name: /撤销/ })).not.toBeInTheDocument();
    expect(within(rosterItem).getByText('只读')).toBeInTheDocument();

    const dbItem = within(history).getByTestId(`field-record-item-${dbLegacyId}`);
    expect(dbItem).toHaveTextContent('历史记录');
    fireEvent.click(within(dbItem).getByTestId(`field-record-revoke-${dbLegacyId}`));
    await waitFor(() => expect(h.store.fieldRecord(dbLegacyId)?.status).toBe('revoked'));
  });
});

describe('Round-1 review regressions (metrics & claims)', () => {
  const rec = (id: string, segmentId: string | null, minutes: number | null, extra: Partial<FieldRecord> = {}): FieldRecord =>
    makeFieldRecord(id, {
      seatHandle: 'x', summary: id, segmentId, attributionQuality: 'clean',
      metrics: { reviewRounds: null, blockersRaised: null, blockersUpheld: null, wallMinutes: null, outputTokens: null, activeWorkMinutes: minutes },
      ...extra,
    });

  it('computes the active-hours median per segment primary, then excludes by the primary attribution (kernel order)', () => {
    const newestFirst = [
      rec('legacy', null, 1000, { attributionQuality: 'legacy', createdAt: 9 }),
      rec('mixed', 'segC', 5, { attributionQuality: 'mixed_switch', createdAt: 8 }),
      rec('revoked', 'segD', 1, { status: 'revoked', confirmedByUser: false, createdAt: 7 }),
      rec('b-lead', 'segB', 60, { createdAt: 6 }),
      rec('a-user', 'segA', 10, { evaluator: 'user', createdAt: 5, decidedAt: 5 }),
      rec('a-lead', 'segA', 10, { createdAt: 4, decidedAt: 4 }),
    ];
    expect(medianActiveMinutes(newestFirst)).toEqual({ median: 35, samples: 2 });
  });

  it('drops a whole segment when its newest primary became mixed_switch, with later-inserted ties winning', () => {
    expect(medianActiveMinutes([
      rec('e-new', 'segE', 10, { attributionQuality: 'mixed_switch', createdAt: 3, decidedAt: 3 }),
      rec('e-old', 'segE', 10, { createdAt: 2, decidedAt: 2 }),
    ])).toEqual({ median: null, samples: 0 });
    expect(medianActiveMinutes([
      rec('f-later', 'segF', 30, { attributionQuality: 'mixed_switch', createdAt: 5, decidedAt: 5 }),
      rec('f-earlier', 'segF', 30, { createdAt: 5, decidedAt: 5 }),
    ])).toEqual({ median: null, samples: 0 });
  });

  it('does not promote time-decayed observation claims into the formal profile', async () => {
    const h = createKernelTestHarness({ withTempDir: true });
    await setupTalentTask(h, 'auto_edit');
    const now = Date.now();
    const old = now - 100 * 86_400_000;
    const synthetic = makeSyntheticProfile({
      confidence: 'low',
      totals: { records: 1, distinctTasks: 1, distinctProjects: 1, mixedExcluded: 0 },
      slices: [], prior: null, latestRev: 1, updatedAt: now,
      claims: [
        { id: 's1', profileKey: ASTRA, kind: 'strengths', text: '一次任务观察到的擅长', status: 'stale', evidenceRecordIds: [], distinctTasks: 1, scopeNote: '单项目验证', lastEvidenceAt: old, createdAt: old, updatedAt: old },
        { id: 's2', profileKey: ASTRA, kind: 'strengths', text: '稳定擅长', status: 'stable', evidenceRecordIds: [], distinctTasks: 2, scopeNote: '单项目验证', lastEvidenceAt: now, createdAt: now, updatedAt: now },
      ],
    });
    const client = withRpcOverrides(h.client, { 'talent/profiles': (res) => ({ ...res, profiles: [synthetic] }) });
    renderWithSwarm(client, <RolesView />);
    const card = await screen.findByTestId(`model-profile-${ASTRA}`);
    const staleSection = within(card).getByTestId('profile-stale-claims');
    expect(staleSection).toHaveTextContent('一次任务观察到的擅长');
    expect(staleSection).toHaveTextContent('擅长');
    expect(staleSection).not.toContainElement(within(card).getByTestId('profile-claim-s2'));
    expect(within(card).queryByTestId('profile-observations')).not.toBeInTheDocument();
  });
});
