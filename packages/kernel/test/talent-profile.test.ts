import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  PROFILE_LIMITS,
  type AssignmentId, type BackendKind, type BackendModelList, type BoardSeq, type FieldRecord,
  type FieldRecordAutoConfirmedPayload, type FieldRecordBatchGatePayload, type FieldRecordId,
  type ProfileUpdateProposalPayload, type SeatId, type TaskId,
} from '@swarmide/shared';
import { Store } from '../src/db/store';
import { Orchestrator } from '../src/orchestrator/orchestrator';
import { RosterSync } from '../src/roster/roster';
import { RpcDispatcher } from '../src/rpc/dispatcher';
import { canonicalModelId, profileKeyOf } from '../src/talent/keys';
import { MANAGED } from '../src/talent/mirror';
import { gitOrThrow } from '../src/worktree/git';
import { WorktreeManager } from '../src/worktree/manager';
import { FlowAdapter } from './helpers/flow';

const INITIAL_ROSTER = `# 人才库

顶部说明与手工调研表必须完整保留。

| 候选人 | 怎么招 | 推理档位 | 擅长 | 短板 |
|---|---|---|---|---|
| Gemini 4 Neon | \`add{model:"gemini-4-neon-<档位>"}\` | low / medium / high | 前端和视觉产出丰富 | 慢 |
| GPT-6.2 Astra | \`codex-run -m gpt-6.2-astra\` | medium / high / xhigh | 找并发 bug 准 | 偏细 |

## 来源

- 手工调研链接保留原样

## 自由笔记

- 用户的个人备注不得被覆盖
`;

async function initGitRepo(dir: string): Promise<void> {
  fs.mkdirSync(dir, { recursive: true });
  await gitOrThrow(dir, ['init', '-b', 'main']);
  await gitOrThrow(dir, ['config', 'user.email', 'test@swarmide.local']);
  await gitOrThrow(dir, ['config', 'user.name', 'SwarmIDE Test']);
  fs.writeFileSync(path.join(dir, 'shared.txt'), 'line1\nline2\n', 'utf8');
  await gitOrThrow(dir, ['add', '.']);
  await gitOrThrow(dir, ['commit', '-m', 'init']);
}

function makeRealEnv(opts: { initialRoster?: string; startMs?: number; models?: Partial<Record<BackendKind, BackendModelList['models']>> } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-talent-'));
  const dbPath = path.join(tmpDir, 'swarm.db');
  const rosterPath = path.join(tmpDir, 'roster.md');
  if (opts.initialRoster !== undefined) fs.writeFileSync(rosterPath, opts.initialRoster, 'utf8');

  let clock = opts.startMs ?? Date.UTC(2026, 11, 5, 10, 0, 0);
  const now = () => clock;
  const advance = (ms: number) => { clock += ms; return clock; };

  const store = new Store(dbPath);
  const makeAdapter = (backend: BackendKind) => {
    const adapter = new FlowAdapter(backend, 'native');
    const list = opts.models?.[backend] ?? [];
    adapter.listModels = async () => ({ backend, models: list, fetchedAt: now(), error: null });
    return adapter;
  };
  const claude = makeAdapter('claude-code');
  const codex = makeAdapter('codex');
  const agy = makeAdapter('antigravity');
  const worktrees = new WorktreeManager(store, { worktreeRoot: path.join(tmpDir, 'wt') });
  const roster = new RosterSync(store, { rosterPath, now });
  const orch = new Orchestrator(store, { 'claude-code': claude, codex, antigravity: agy }, worktrees, roster, null, {
    dataDir: path.join(tmpDir, 'data'),
    experienceMirrorEnabled: false,
    now,
  });
  const rpc = new RpcDispatcher(orch);
  const cleanup = async () => {
    await orch.shutdown();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };
  return { tmpDir, dbPath, rosterPath, store, roster, orch, rpc, claude, codex, agy, now, advance, cleanup };
}

test('M0: model segment attribution on switch_model, mixed_switch excluded from L2, fromSnapshot.effort & activeWorkMinutes', async () => {
  const env = makeRealEnv({ initialRoster: INITIAL_ROSTER });
  try {
    const repoDir = path.join(env.tmpDir, 'alpha-repo');
    await initGitRepo(repoDir);

    const created = await env.orch.createTask({
      title: '敏感内部项目标题',
      projectDir: repoDir,
      lead: { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' },
      permission: 'full_access',
    });
    const taskId = created.task.id;
    const leadId = created.task.leadSeatId;
    const leadCtx = { taskId, seatId: leadId, role: 'lead' as const };

    // Hire author with effort suffix in modelId (`gemini-4-neon-high`, effort: null -> extracted to 'high') and reviewer
    const staffed = await env.orch.handleMcpTool(leadCtx, 'propose_staffing', {
      rows: [
        {
          handle: '开发',
          charter: { responsibility: '核心实现', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
          model: { backend: 'antigravity', modelId: 'gemini-4-neon-high', effort: null },
          permission: 'auto_edit',
          access: 'write',
          checks: [],
          candidateId: null,
        },
        {
          handle: '审查',
          charter: { responsibility: '代码审查', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
          model: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' },
          permission: 'read_only',
          access: 'read',
          checks: ['开发'],
          candidateId: null,
        },
      ],
    }) as { seats: Array<{ id: SeatId; handle: string }> };
    const devId = staffed.seats.find((s) => s.handle === '开发')!.id;
    const revId = staffed.seats.find((s) => s.handle === '审查')!.id;
    const devCtx = { taskId, seatId: devId, role: 'member' as const };
    const revCtx = { taskId, seatId: revId, role: 'member' as const };

    // Initial hire segment extracts effort='high' and canonical profileKey
    const segs0 = env.store.segmentsOfSeat(taskId, devId);
    assert.equal(segs0.length, 1);
    assert.equal(segs0[0]!.profileKey, 'antigravity::gemini-4-neon');
    assert.equal(segs0[0]!.effort, 'high');
    assert.equal(segs0[0]!.reason, 'hire');

    // Idle for 30 minutes before actual work (must NOT inflate activeWorkMinutes)
    env.advance(30 * 60_000);

    // Delivery 1: completed cleanly under segment 1 (gemini-4-neon-high) with 4 minutes of real turn execution
    const asg1 = await env.orch.handleMcpTool(leadCtx, 'assign', { seatHandle: '开发', brief: '实现功能一', checkers: ['审查'] }) as { assignment: { id: AssignmentId } };
    // Wait for executeTurn to finish open() + send() before advancing the clock and emitting turn_end
    for (let i = 0; i < 100 && env.agy.sent.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    const devHandle1 = env.agy.sent.at(-1)?.handle;
    assert.ok(devHandle1, 'expected dev turn to start on antigravity adapter');
    env.advance(4 * 60_000);
    env.agy.finish(devHandle1);
    for (let i = 0; i < 100 && env.store.getSeat(taskId, devId)!.runtime !== 'idle'; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(env.store.getSeat(taskId, devId)!.runtime, 'idle');

    const devWt1 = env.store.worktree(taskId, devId)!;
    fs.writeFileSync(path.join(devWt1.path, 'f1.txt'), 'ok1\n', 'utf8');
    const sub1 = await env.orch.handleMcpTool(devCtx, 'submit_for_review', { assignmentId: asg1.assignment.id, summary: '完成功能一' }) as { deliverySha: string };
    // Verify board_events.fromSnapshot carries effort
    const reqEv1 = env.store.seatEventsOfKind(taskId, devId, 'review_request')[0]!;
    const fullReqEv1 = env.store.getEvent(taskId, reqEv1.seq as BoardSeq)!;
    assert.equal(fullReqEv1.fromSnapshot?.effort, null);
    assert.equal(fullReqEv1.fromSnapshot?.modelId, 'gemini-4-neon-high');

    env.advance(60_000);
    await env.orch.handleMcpTool(revCtx, 'review_verdict', {
      assignmentId: asg1.assignment.id, round: 1, reviewedSha: sub1.deliverySha, verdict: 'approve', blockers: [], suggestions: [],
    });
    await env.orch.handleMcpTool(leadCtx, 'accept_and_merge', { assignmentId: asg1.assignment.id });

    // Switch dev to codex / gpt-6.2-astra (xhigh) -> opens segment 2
    env.advance(5 * 60_000);
    await env.orch.handleMcpTool(leadCtx, 'switch_model', { seatHandle: '开发', backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'xhigh' });
    const segs1 = env.store.segmentsOfSeat(taskId, devId);
    assert.equal(segs1.length, 2);
    assert.ok(segs1[0]!.endedAt !== null);
    assert.equal(segs1[1]!.profileKey, 'codex::gpt-6.2-astra');
    assert.equal(segs1[1]!.effort, 'xhigh');
    assert.equal(segs1[1]!.reason, 'switch');

    // Delivery 2: starts under segment 2 (gpt-6.2-astra), gets changes_requested, then switches to segment 3 (gemini-4-neon-medium) mid-delivery!
    env.advance(60_000);
    const asg2 = await env.orch.handleMcpTool(leadCtx, 'assign', { seatHandle: '开发', brief: '实现功能二', checkers: ['审查'] }) as { assignment: { id: AssignmentId } };
    env.advance(60_000);
    fs.writeFileSync(path.join(devWt1.path, 'f2.txt'), 'draft\n', 'utf8');
    const sub2r1 = await env.orch.handleMcpTool(devCtx, 'submit_for_review', { assignmentId: asg2.assignment.id, summary: '功能二初版' }) as { deliverySha: string };
    const reqEv2 = env.store.getEvent(taskId, env.store.seatEventsOfKind(taskId, devId, 'review_request').at(-1)!.seq as BoardSeq)!;
    assert.equal(reqEv2.fromSnapshot?.effort, 'xhigh');

    env.advance(60_000);
    await env.orch.handleMcpTool(revCtx, 'review_verdict', {
      assignmentId: asg2.assignment.id, round: 1, reviewedSha: sub2r1.deliverySha, verdict: 'changes_requested',
      blockers: [{ file: 'f2.txt', line: 1, repro: 'check', why: '未处理边界' }], suggestions: [],
    });

    // Mid-delivery switch to gemini-4-neon (medium) -> segment 3
    env.advance(60_000);
    await env.orch.handleMcpTool(leadCtx, 'switch_model', { seatHandle: '开发', backend: 'antigravity', modelId: 'gemini-4-neon', effort: 'medium' });
    const segs2 = env.store.segmentsOfSeat(taskId, devId);
    assert.equal(segs2.length, 3);

    env.advance(60_000);
    fs.writeFileSync(path.join(devWt1.path, 'f2.txt'), 'fixed\n', 'utf8');
    const sub2r2 = await env.orch.handleMcpTool(devCtx, 'submit_for_review', { assignmentId: asg2.assignment.id, summary: '功能二修复' }) as { deliverySha: string };
    env.advance(60_000);
    await env.orch.handleMcpTool(revCtx, 'review_verdict', {
      assignmentId: asg2.assignment.id, round: 2, reviewedSha: sub2r2.deliverySha, verdict: 'approve', blockers: [], suggestions: [],
    });
    await env.orch.handleMcpTool(leadCtx, 'accept_and_merge', { assignmentId: asg2.assignment.id });

    // Submit L1 records for all 3 segments of dev
    const submitted = await env.orch.handleMcpTool(leadCtx, 'submit_field_records', {
      records: [
        { seatHandle: '开发', segmentId: segs2[0]!.id, summary: '首轮实现结构清晰，一次通过审查' },
        { seatHandle: '开发', segmentId: segs2[1]!.id, summary: '中途切换前的实现存在边界遗漏' },
        { seatHandle: '开发', segmentId: segs2[2]!.id, summary: '接力修复了剩余边界问题' },
      ],
    }) as { mode: string; records: Array<{ id: FieldRecordId; profileKey: string; effort: string | null; attributionQuality: string }> };
    assert.equal(submitted.mode, 'auto_confirmed');

    const rSeg0 = env.store.fieldRecord(submitted.records[0]!.id)!;
    const rSeg1 = env.store.fieldRecord(submitted.records[1]!.id)!;
    const rSeg2 = env.store.fieldRecord(submitted.records[2]!.id)!;

    // Segment 1: clean, activeWorkMinutes=4 (NOT wallMinutes=35!), belongs to antigravity::gemini-4-neon (high)
    assert.equal(rSeg0.profileKey, 'antigravity::gemini-4-neon');
    assert.equal(rSeg0.effort, 'high');
    assert.equal(rSeg0.attributionQuality, 'clean');
    assert.equal(rSeg0.metrics.activeWorkMinutes, 4);
    assert.ok((rSeg0.metrics.wallMinutes ?? 0) >= 35);

    // Segments 2 & 3: mid-delivery relay -> BOTH marked mixed_switch
    assert.equal(rSeg1.profileKey, 'codex::gpt-6.2-astra');
    assert.equal(rSeg1.effort, 'xhigh');
    assert.equal(rSeg1.attributionQuality, 'mixed_switch');
    assert.equal(rSeg2.profileKey, 'antigravity::gemini-4-neon');
    assert.equal(rSeg2.effort, 'medium');
    assert.equal(rSeg2.attributionQuality, 'mixed_switch');

    // L2 aggregation: gemini-4-neon combines both efforts under one card, sliced by (effort, roleCategory);
    // mixed_switch records are preserved in L1 but excluded from L2 delivery/firstPass denominators!
    const geminiProfile = await env.rpc.call('talent/profile', { profileKey: 'antigravity::gemini-4-neon-high' });
    assert.equal(geminiProfile.profileKey, 'antigravity::gemini-4-neon');
    assert.equal(geminiProfile.totals.records, 2);
    assert.equal(geminiProfile.totals.mixedExcluded, 1);
    const highSlice = geminiProfile.slices.find((s) => s.effort === 'high' && s.roleCategory === 'impl')!;
    assert.equal(highSlice.deliveries, 1);
    assert.equal(highSlice.firstPassDeliveries, 1);
    assert.equal(highSlice.activeWorkMinutes, 4);
    const medSlice = geminiProfile.slices.find((s) => s.effort === 'medium' && s.roleCategory === 'impl')!;
    assert.equal(medSlice.records, 1);
    assert.equal(medSlice.mixedExcluded, 1);
    assert.equal(medSlice.deliveries, 0);

    const astraProfile = await env.rpc.call('talent/profile', { profileKey: 'codex::gpt-6.2-astra' });
    assert.equal(astraProfile.totals.records, 1);
    assert.equal(astraProfile.totals.mixedExcluded, 1);
    assert.equal(astraProfile.slices[0]!.deliveries, 0);
  } finally {
    await env.cleanup();
  }
});

test('M0: upheld blocker rate (auto-demoted + arbitrated + waived separated), integration_conflict excluded from rework & confounders', async () => {
  const env = makeRealEnv({ initialRoster: INITIAL_ROSTER });
  try {
    const repoDir = path.join(env.tmpDir, 'beta-repo');
    await initGitRepo(repoDir);

    const created = await env.orch.createTask({
      title: '质量指标核验',
      projectDir: repoDir,
      lead: { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' },
      permission: 'full_access',
    });
    const taskId = created.task.id;
    const leadId = created.task.leadSeatId;
    const leadCtx = { taskId, seatId: leadId, role: 'lead' as const };

    const staffed = await env.orch.handleMcpTool(leadCtx, 'propose_staffing', {
      rows: [
        {
          handle: '甲开发',
          charter: { responsibility: '实现模块甲', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
          model: { backend: 'antigravity', modelId: 'gemini-4-neon', effort: 'high' },
          permission: 'auto_edit', access: 'write', checks: [], candidateId: null,
        },
        {
          handle: '乙开发',
          charter: { responsibility: '实现模块乙', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
          model: { backend: 'antigravity', modelId: 'gemini-4-neon', effort: 'medium' },
          permission: 'auto_edit', access: 'write', checks: [], candidateId: null,
        },
        {
          handle: '审查官',
          charter: { responsibility: '代码审查', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
          model: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' },
          permission: 'read_only', access: 'read', checks: ['甲开发', '乙开发'], candidateId: null,
        },
      ],
    }) as { seats: Array<{ id: SeatId; handle: string }> };
    const devA = staffed.seats.find((s) => s.handle === '甲开发')!.id;
    const devB = staffed.seats.find((s) => s.handle === '乙开发')!.id;
    const revId = staffed.seats.find((s) => s.handle === '审查官')!.id;
    const devACtx = { taskId, seatId: devA, role: 'member' as const };
    const devBCtx = { taskId, seatId: devB, role: 'member' as const };
    const revCtx = { taskId, seatId: revId, role: 'member' as const };

    // Assign both devs on the same file to trigger a real integration_conflict on devB
    const asgA = await env.orch.handleMcpTool(leadCtx, 'assign', { seatHandle: '甲开发', brief: '改 shared.txt', checkers: ['审查官'] }) as { assignment: { id: AssignmentId } };
    const asgB = await env.orch.handleMcpTool(leadCtx, 'assign', { seatHandle: '乙开发', brief: '改 shared.txt 冲突测试', checkers: ['审查官'] }) as { assignment: { id: AssignmentId } };
    const wtA = env.store.worktree(taskId, devA)!;
    const wtB = env.store.worktree(taskId, devB)!;

    // DevA round 1: Reviewer submits 3 raw blockers:
    //  - 1 missing line -> auto-demoted by sanitizer
    //  - 1 demoted by lead arbitration
    //  - 1 upheld
    env.advance(60_000);
    fs.writeFileSync(path.join(wtA.path, 'shared.txt'), 'line1-A\nline2\n', 'utf8');
    const subA1 = await env.orch.handleMcpTool(devACtx, 'submit_for_review', { assignmentId: asgA.assignment.id, summary: '甲初版' }) as { deliverySha: string };
    env.advance(60_000);
    await env.orch.handleMcpTool(revCtx, 'review_verdict', {
      assignmentId: asgA.assignment.id, round: 1, reviewedSha: subA1.deliverySha, verdict: 'changes_requested',
      blockers: [
        { file: 'shared.txt', line: null, repro: 'missing line', why: '缺行号应自动降级' },
        { file: 'shared.txt', line: 1, repro: 'r1', why: '脱离前提的假阻断' },
        { file: 'shared.txt', line: 2, repro: 'r2', why: '真实逻辑缺陷' },
      ],
      suggestions: [],
    });
    // Lead arbitrates index 0 ('脱离前提的假阻断') -> demoted; index 1 remains
    env.advance(60_000);
    await env.orch.handleMcpTool(leadCtx, 'arbitrate_review', {
      assignmentId: asgA.assignment.id, round: 1, demoteIndices: [0], rationale: '该项脱离单进程架构前提，降级为建议',
    });

    // DevA round 2: Reviewer raises 1 blocker -> escalates (maxReviewRounds=2) -> lead waives it!
    env.advance(60_000);
    fs.writeFileSync(path.join(wtA.path, 'shared.txt'), 'line1-A2\nline2\n', 'utf8');
    const subA2 = await env.orch.handleMcpTool(devACtx, 'submit_for_review', { assignmentId: asgA.assignment.id, summary: '甲修复版' }) as { deliverySha: string };
    env.advance(60_000);
    await env.orch.handleMcpTool(revCtx, 'review_verdict', {
      assignmentId: asgA.assignment.id, round: 2, reviewedSha: subA2.deliverySha, verdict: 'changes_requested',
      blockers: [{ file: 'shared.txt', line: 1, repro: 'r3', why: '后续可改进项' }], suggestions: [],
    });
    const escGate = env.store.pendingGates(taskId, ['review_escalation']).at(-1)!;
    env.advance(60_000);
    await env.orch.handleMcpTool(leadCtx, 'resolve_decision', {
      gateSeq: escGate.seq, decision: 'waive', rationale: '留待下期处理，本次豁免合入',
    });
    const mergeA = await env.orch.handleMcpTool(leadCtx, 'accept_and_merge', { assignmentId: asgA.assignment.id }) as { status: string };
    assert.equal(mergeA.status, 'merged');

    // DevB: edits same line -> approved round 1 -> accept_and_merge hits REAL integration_conflict -> resolves & resubmits round 2 -> approved & merged
    env.advance(60_000);
    fs.writeFileSync(path.join(wtB.path, 'shared.txt'), 'line1-B\nline2\n', 'utf8');
    const subB1 = await env.orch.handleMcpTool(devBCtx, 'submit_for_review', { assignmentId: asgB.assignment.id, summary: '乙初版' }) as { deliverySha: string };
    env.advance(60_000);
    await env.orch.handleMcpTool(revCtx, 'review_verdict', {
      assignmentId: asgB.assignment.id, round: 1, reviewedSha: subB1.deliverySha, verdict: 'approve', blockers: [], suggestions: [],
    });
    env.advance(60_000);
    const mergeBConflict = await env.orch.handleMcpTool(leadCtx, 'accept_and_merge', { assignmentId: asgB.assignment.id }) as { status: string };
    assert.equal(mergeBConflict.status, 'conflict');

    // DevB merges integration branch, resolves conflict, resubmits round 2
    const integrationBranch = env.store.getTask(taskId)!.integrationBranch!;
    try { await gitOrThrow(wtB.path, ['merge', integrationBranch]); } catch { /* expected conflict */ }
    fs.writeFileSync(path.join(wtB.path, 'shared.txt'), 'line1-A2-and-B\nline2\n', 'utf8');
    await gitOrThrow(wtB.path, ['add', 'shared.txt']);
    await gitOrThrow(wtB.path, ['commit', '-m', 'resolve conflict']);
    env.advance(60_000);
    const subB2 = await env.orch.handleMcpTool(devBCtx, 'submit_for_review', { assignmentId: asgB.assignment.id, summary: '解决合入冲突后重提' }) as { deliverySha: string };
    env.advance(60_000);
    await env.orch.handleMcpTool(revCtx, 'review_verdict', {
      assignmentId: asgB.assignment.id, round: 2, reviewedSha: subB2.deliverySha, verdict: 'approve', blockers: [], suggestions: [],
    });
    env.advance(60_000);
    const mergeBOk = await env.orch.handleMcpTool(leadCtx, 'accept_and_merge', { assignmentId: asgB.assignment.id }) as { status: string; closingChecklist?: string };
    assert.equal(mergeBOk.status, 'merged');
    // Unified closing checklist appears on the final merge!
    assert.ok(mergeBOk.closingChecklist);
    assert.match(mergeBOk.closingChecklist, /统一收尾清单/);
    assert.match(mergeBOk.closingChecklist, /复盘本任务是否遇到跨任务可复用的暗坑/);
    assert.match(mergeBOk.closingChecklist, /模型简历总结（L3/);
    assert.match(mergeBOk.closingChecklist, /已剔除合入冲突 1 轮/);
    assert.match(mergeBOk.closingChecklist, /仲裁降级 1/);
    assert.match(mergeBOk.closingChecklist, /缺项降级 1/);
    assert.match(mergeBOk.closingChecklist, /豁免 1 单列/);

    // Submit L1 records (devA marked with confounder 'spec_change'; devB clean despite integration_conflict!)
    const sub = await env.orch.handleMcpTool(leadCtx, 'submit_field_records', {
      records: [
        { seatHandle: '审查官', summary: '能发现逻辑缺陷，但偶发越界前提阻断' },
        { seatHandle: '甲开发', summary: '按反馈完成修复，需求中途有调整', confounders: ['spec_change'] },
        { seatHandle: '乙开发', summary: '独立实现稳健，一次通过功能审查' },
      ],
    }) as { records: Array<{ id: FieldRecordId; seatHandle: string }> };

    const revRec = env.store.fieldRecord(sub.records.find((r) => r.seatHandle === '审查官')!.id)!;
    // raw=4 (3 in r1 + 1 in r2), autoDemoted=1, arbitrated=1, waived=1, upheld=1 (NOT equal to raised!)
    assert.equal(revRec.metrics.blockersRaised, 4);
    assert.equal(revRec.metrics.blockersAutoDemoted, 1);
    assert.equal(revRec.metrics.blockersArbitrated, 1);
    assert.equal(revRec.metrics.blockersWaived, 1);
    assert.equal(revRec.metrics.blockersUpheld, 1);

    const devBRec = env.store.fieldRecord(sub.records.find((r) => r.seatHandle === '乙开发')!.id)!;
    // integration_conflict round was stripped: qualityReworkRounds=0, firstPassDeliveries=1!
    assert.equal(devBRec.metrics.integrationConflictRounds, 1);
    assert.equal(devBRec.metrics.qualityReworkRounds, 0);
    assert.equal(devBRec.metrics.firstPassDeliveries, 1);

    // Check L2 slice: devA (high) has confounder 'spec_change' so reworkDeliveries=0; devB (medium) has reworkDeliveries=1, firstPass=1
    const geminiProf = await env.rpc.call('talent/profile', { profileKey: 'antigravity::gemini-4-neon' });
    const highSlice = geminiProf.slices.find((s) => s.effort === 'high')!;
    assert.equal(highSlice.deliveries, 1);
    assert.equal(highSlice.reworkDeliveries, 0);
    const medSlice = geminiProf.slices.find((s) => s.effort === 'medium')!;
    assert.equal(medSlice.reworkDeliveries, 1);
    assert.equal(medSlice.firstPassDeliveries, 1);
    assert.equal(medSlice.qualityReworkRounds, 0);

    // Verify lossless legacy migration backfill on review_verdicts when raw_blockers_count is NULL
    env.store.kernelDb.run(
      'INSERT INTO review_verdicts(id, task_id, assignment_id, checker_seat_id, round, reviewed_sha, verdict, blockers_json, suggestions_json, created_at, raw_blockers_count, auto_demoted_count) VALUES (?,?,?,?,?,?,?,?,?,?,NULL,0)',
      'rv_legacy_1', taskId, asgA.assignment.id, revId, 99, '0'.repeat(40), 'changes_requested',
      JSON.stringify([{ file: 'a.ts', line: 1, repro: 'x', why: 'y' }]),
      JSON.stringify(['[主控仲裁降级] a.ts:2 | fake', '[降级为建议·缺 line] a.ts | no line']),
      env.now(),
    );
    const reopened = new Store(env.dbPath);
    try {
      const migrated = reopened.kernelDb.get('SELECT raw_blockers_count, auto_demoted_count FROM review_verdicts WHERE id = ?', 'rv_legacy_1')!;
      assert.equal(migrated.raw_blockers_count, 3);
      assert.equal(migrated.auto_demoted_count, 1);
    } finally {
      reopened.close();
    }
  } finally {
    await env.cleanup();
  }
});

test('M0+M1: SQLite-first tx, dedupeKey idempotency, draft read isolation, managed-block mirror & sha256 conflict protection', async () => {
  const env = makeRealEnv({ initialRoster: INITIAL_ROSTER });
  try {
    // Non-full_access task -> L1 records stay in draft behind a single field_record_batch gate
    const created = await env.orch.createTask({
      title: '机密代号任务标题',
      projectDir: null,
      lead: { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' },
      permission: 'ask',
    });
    const taskId = created.task.id;
    const leadCtx = { taskId, seatId: created.task.leadSeatId, role: 'lead' as const };

    const proposal = await env.orch.handleMcpTool(leadCtx, 'propose_staffing', {
      rows: [
        {
          handle: '研发一', charter: { responsibility: '实现', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
          model: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' }, permission: 'read_only', access: 'read', checks: [], candidateId: null,
        },
        {
          handle: '研发二', charter: { responsibility: '设计', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
          model: { backend: 'antigravity', modelId: 'gemini-4-neon', effort: 'high' }, permission: 'read_only', access: 'read', checks: [], candidateId: null,
        },
      ],
    }) as { proposalSeq: BoardSeq };
    await env.rpc.call('staffing/decide', { taskId, proposalSeq: proposal.proposalSeq, decision: 'approve' });
    const dev1Id = env.store.seatByHandle(taskId, '研发一')!.id;
    const dev2Id = env.store.seatByHandle(taskId, '研发二')!.id;
    await env.orch.handleMcpTool({ taskId, seatId: dev1Id, role: 'member' }, 'report_done', { summary: '完成实现排查' });
    await env.orch.handleMcpTool({ taskId, seatId: dev2Id, role: 'member' }, 'report_done', { summary: '完成设计方案' });

    // Submit batch of 2 drafts
    const batch = await env.orch.handleMcpTool(leadCtx, 'submit_field_records', {
      records: [
        { seatHandle: '研发一', summary: '拆解问题有条理，定位缺陷快' },
        { seatHandle: '研发二', summary: '方案视角广，权衡清晰' },
      ],
    }) as { mode: string; seq: BoardSeq; records: Array<{ id: FieldRecordId; seatHandle: string; status: string; outcome: string }> };
    assert.equal(batch.mode, 'pending_user_confirmation');
    assert.equal(batch.records.length, 2);
    assert.ok(batch.records.every((r) => r.status === 'draft'));

    // Read-side isolation: default fieldRecord/list MUST NOT leak drafts; roster.md MUST NOT be touched yet
    const publicBefore = await env.rpc.call('fieldRecord/list', {});
    assert.ok(!publicBefore.some((r) => r.id === batch.records[0]!.id || r.id === batch.records[1]!.id));
    assert.equal(fs.readFileSync(env.rosterPath, 'utf8'), INITIAL_ROSTER);

    // User decides batch: confirm #1 with edited summary, ignore #2
    const rec1Id = batch.records[0]!.id;
    const rec2Id = batch.records[1]!.id;
    const decided = await env.rpc.call('fieldRecord/decideBatch', {
      taskId,
      gateSeq: batch.seq,
      items: [
        { recordId: rec1Id, action: 'confirm', summary: '拆解复杂问题有条理，定位缺陷准确' },
        { recordId: rec2Id, action: 'ignore' },
      ],
    });
    assert.equal(decided.confirmed.length, 1);
    assert.equal(decided.ignored.length, 1);

    // Ignored record must never leak to default list or mirror
    const publicAfter = await env.rpc.call('fieldRecord/list', {});
    assert.ok(publicAfter.some((r) => r.id === rec1Id));
    assert.ok(!publicAfter.some((r) => r.id === rec2Id));

    // roster.md: original manual content preserved byte-for-byte; only managed blocks written; no raw taskTitle
    const rendered = fs.readFileSync(env.rosterPath, 'utf8');
    assert.ok(rendered.startsWith(INITIAL_ROSTER));
    assert.ok(rendered.includes(MANAGED.profiles.start) && rendered.includes(MANAGED.profiles.end));
    assert.ok(rendered.includes(MANAGED.records.start) && rendered.includes(MANAGED.records.end));
    assert.ok(rendered.includes('拆解复杂问题有条理，定位缺陷准确'));
    assert.ok(!rendered.includes('方案视角广'));
    assert.ok(!rendered.includes('机密代号任务标题'));

    // Idempotency via dedupeKey UNIQUE: identical content is deduplicated; changed content or ignored/revoked segments can be updated/rewritten without duplicate rows
    const retrySame = await env.orch.handleMcpTool(leadCtx, 'submit_field_records', {
      records: [
        { seatHandle: '研发一', summary: '拆解复杂问题有条理，定位缺陷准确' },
      ],
    }) as { records: Array<{ outcome: string }> };
    assert.equal(retrySame.records[0]!.outcome, 'deduplicated');
    assert.equal(env.store.fieldRecords(taskId).length, 2);

    // Lead can update confirmed records, rewrite ignored/revoked records, and revoke records directly via revoke_field_records
    const retryEdit = await env.orch.handleMcpTool(leadCtx, 'submit_field_records', {
      records: [
        { seatHandle: '研发一', summary: '拆解复杂问题有条理，定位缺陷准确（已复核）' },
        { seatHandle: '研发二', summary: '补记边界观察' },
      ],
    }) as { records: Array<{ id: FieldRecordId; outcome: string }> };
    assert.equal(retryEdit.records[0]!.outcome, 'updated');
    assert.equal(retryEdit.records[1]!.outcome, 'updated');
    assert.equal(env.store.fieldRecords(taskId).length, 2);
    // Restore original confirmed state of 研发一 and revoke 研发二 via lead MCP tool revoke_field_records
    await env.orch.handleMcpTool(leadCtx, 'revoke_field_records', { seatHandle: '研发二', reason: '测试主控撤销' });
    assert.equal(env.store.fieldRecord(retryEdit.records[1]!.id)!.status, 'revoked');
    const restored = await env.rpc.call('fieldRecord/confirm', { id: retryEdit.records[0]!.id, edits: { summary: '拆解复杂问题有条理，定位缺陷准确' } });
    assert.equal(restored.status, 'confirmed');
    const renderedAfter = fs.readFileSync(env.rosterPath, 'utf8');

    // Hand-edit inside managed records block -> sha256 guard aborts overwrite and exposes conflict!
    const handEdited = renderedAfter.replace('拆解复杂问题有条理，定位缺陷准确', '手工润色后的评价文本');
    fs.writeFileSync(env.rosterPath, handEdited, 'utf8');

    // Trigger another write via userCreateFieldRecord -> SQLite commits, mirror detects sha256 mismatch and refuses overwrite
    const leadSeat = env.store.getSeat(taskId, created.task.leadSeatId)!;
    const userRec = await env.rpc.call('fieldRecord/userCreate', {
      taskId, seatId: leadSeat.id, summary: '主控任务拆分合理，推进节奏稳',
    });
    assert.equal(userRec.evaluator, 'user');
    assert.equal(userRec.roleCategory, 'lead');

    // Hand edit MUST still be on disk untouched!
    assert.equal(fs.readFileSync(env.rosterPath, 'utf8'), handEdited);
    const profilesWithConflict = await env.rpc.call('talent/profiles', {});
    assert.equal(profilesWithConflict.mirror.state, 'conflict');
    assert.ok(profilesWithConflict.mirror.message);

    // Resolve conflict with 'import': imports the hand-edited summary into SQLite, then re-renders cleanly
    const imported = await env.rpc.call('talent/resolveMirrorConflict', { strategy: 'import' });
    assert.equal(imported.imported, 1);
    assert.equal(imported.mirror.state, 'synced');
    assert.equal(env.store.fieldRecord(rec1Id)!.summary, '手工润色后的评价文本');
    const syncedDisk = fs.readFileSync(env.rosterPath, 'utf8');
    assert.ok(syncedDisk.includes('手工润色后的评价文本'));
    assert.ok(syncedDisk.includes('主控任务拆分合理，推进节奏稳'));
    assert.ok(syncedDisk.startsWith(INITIAL_ROSTER));
  } finally {
    await env.cleanup();
  }
});

test('M0: hard guards block non-lead/readonly seats, lead self-evaluation, paths/project names/URLs/secrets', async () => {
  const env = makeRealEnv({ initialRoster: INITIAL_ROSTER });
  try {
    const projectDir = path.join(env.tmpDir, 'SecretPhoenixProj');
    fs.mkdirSync(projectDir, { recursive: true });
    const created = await env.orch.createTask({
      title: '护栏验证',
      projectDir,
      lead: { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' },
      permission: 'full_access',
    });
    const taskId = created.task.id;
    const leadId = created.task.leadSeatId;
    const leadCtx = { taskId, seatId: leadId, role: 'lead' as const };

    const staffed = await env.orch.handleMcpTool(leadCtx, 'propose_staffing', {
      rows: [
        {
          handle: '只读审查', charter: { responsibility: '审查', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
          model: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' }, permission: 'read_only', access: 'read', checks: [], candidateId: null,
        },
      ],
    }) as { seats: Array<{ id: SeatId; handle: string }> };
    const memberId = staffed.seats[0]!.id;
    const memberCtx = { taskId, seatId: memberId, role: 'member' as const };
    // Give the member substantive work so text-guard tests below reach checkProfileText
    await env.orch.handleMcpTool(memberCtx, 'report_done', { summary: '完成只读审查结论' });

    // 1. Read-only / member seat rejected on all résumé tools (even if role claim were spoofed!)
    for (const [tool, args] of [
      ['submit_field_records', { records: [{ seatHandle: '只读审查', summary: '正常描述' }] }],
      ['draft_field_record', { seatHandle: '只读审查', summary: '正常描述' }],
      ['propose_profile_update', { profileKey: 'codex::gpt-6.2-astra', rationale: '测试理由', ops: [] }],
      ['talent_profile_get', { profileKey: 'codex::gpt-6.2-astra' }],
      ['check_resources', { refresh: false }],
    ] as const) {
      await assert.rejects(() => env.orch.handleMcpTool(memberCtx, tool, args as Record<string, unknown>), /forbidden|lead|主控/);
      // Even spoofing ctx.role='lead' while seatId is a member seat must be rejected by DB seat.role check
      await assert.rejects(() => env.orch.handleMcpTool({ taskId, seatId: memberId, role: 'lead' }, tool, args as Record<string, unknown>), /forbidden|lead|主控/);
    }

    // 2. Lead cannot self-evaluate its own seat, and cannot use its own seat's record as L3 evidence
    await assert.rejects(
      () => env.orch.handleMcpTool(leadCtx, 'submit_field_records', { records: [{ seatHandle: '主控', summary: '统筹很稳' }] }),
      /主控不能给自身座位写定性评价/,
    );
    await assert.rejects(
      () => env.orch.handleMcpTool(leadCtx, 'draft_field_record', { seatHandle: '主控', summary: '统筹很稳' }),
      /主控不能给自身座位写定性评价/,
    );
    const leadUserRec = await env.rpc.call('fieldRecord/userCreate', { taskId, seatId: leadId, summary: '用户评价主控拆解清晰' });
    await assert.rejects(
      () => env.orch.handleMcpTool(leadCtx, 'propose_profile_update', {
        profileKey: 'claude-code::claude-opus-5-5', rationale: '试图引用主控自身座位记录', ops: [{ op: 'add', kind: 'observations', text: '主控拆解清晰', evidenceRecordIds: [leadUserRec.id] }],
      }),
      /主控自身座位的记录不能作为证据/,
    );

    // 3. Path / projectDir basename / URL / secret hard interception
    const forbiddenSamples = [
      '修改了 /Users/alice/code 下的逻辑',
      '读了 ~/notes 里的方案',
      '路径在 C:\\work\\app 下出错',
      '改 packages/kernel/src/roster.ts 很稳',
      '编辑 src/index.ts 时漏了边界',
      '处理 dispatcher.ts 速度较快',
      '在 SecretPhoenixProj 中表现不错',
      '参考了 https://internal.corp.example/doc',
      '配置了 sk-AbCdEfGhIjKlMnOpQrStUvWx',
      '携带了 ghp_1234567890abcdef1234567890',
      '日志里出现 api_key=abc12345 导致失败',
    ];
    for (const bad of forbiddenSamples) {
      await assert.rejects(
        () => env.orch.handleMcpTool(leadCtx, 'submit_field_records', { records: [{ seatHandle: '只读审查', summary: bad }] }),
        /全局记录|项目目录名|包含/,
        `expected rejection for: ${bad}`,
      );
    }

    // Well-known library name like Node.js must NOT be falsely rejected
    const ok = await env.orch.handleMcpTool(leadCtx, 'submit_field_records', {
      records: [{ seatHandle: '只读审查', summary: '处理 Node.js 异步竞态与并发审查稳定可靠' }],
    }) as { records: Array<{ status: string }> };
    assert.equal(ok.records[0]!.status, 'confirmed');
  } finally {
    await env.cleanup();
  }
});

test('M2: full_access auto-confirm + one-click undo cascade, L3 distinctTasks>=2 gate, 90d stale & revision rollback', async () => {
  const start = Date.UTC(2026, 0, 1, 10, 0, 0);
  const env = makeRealEnv({ initialRoster: INITIAL_ROSTER, startMs: start });
  try {
    const dir1 = path.join(env.tmpDir, 'proj-one');
    const dir2 = path.join(env.tmpDir, 'proj-two');
    fs.mkdirSync(dir1, { recursive: true });
    fs.mkdirSync(dir2, { recursive: true });

    // Task 1 (project 1) in full_access
    const t1 = await env.orch.createTask({
      title: '任务一', projectDir: dir1,
      lead: { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' }, permission: 'full_access',
    });
    const lead1Ctx = { taskId: t1.task.id, seatId: t1.task.leadSeatId, role: 'lead' as const };
    const s1 = await env.orch.handleMcpTool(lead1Ctx, 'propose_staffing', {
      rows: [{
        handle: '审查甲', charter: { responsibility: '代码审查', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
        model: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' }, permission: 'read_only', access: 'read', checks: [], candidateId: null,
      }],
    }) as { seats: Array<{ id: SeatId }> };
    await env.orch.handleMcpTool({ taskId: t1.task.id, seatId: s1.seats[0]!.id, role: 'member' }, 'report_done', { summary: '任务一审查完成' });
    const sub1 = await env.orch.handleMcpTool(lead1Ctx, 'submit_field_records', {
      records: [{ seatHandle: '审查甲', summary: '并发锁审查敏锐，无漏报' }],
    }) as { mode: string; seq: BoardSeq; records: Array<{ id: FieldRecordId }> };
    assert.equal(sub1.mode, 'auto_confirmed');
    const rec1Id = sub1.records[0]!.id;

    // Verify full_access emitted a lightweight system notice with undo payload and NO delivery for that notice seq
    const noticeEv = env.store.getEvent(t1.task.id, sub1.seq)!;
    assert.equal(noticeEv.kind, 'system');
    const noticePayload = noticeEv.payload as FieldRecordAutoConfirmedPayload;
    assert.equal(noticePayload.type, 'field_record_auto_confirmed');
    assert.deepEqual(noticePayload.undo.params.recordIds, [rec1Id]);
    assert.ok(!env.store.deliveriesFor(t1.task.id, t1.task.leadSeatId, ['pending', 'delivered', 'consumed']).some((d) => d.seq === sub1.seq));

    // Attempt to bind a draft (unconfirmed) record or cross-model record to propose_profile_update -> MUST FAIL
    const tDraft = await env.orch.createTask({
      title: '草稿拦截验证', projectDir: dir1,
      lead: { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' }, permission: 'ask',
    });
    const leadDCtx = { taskId: tDraft.task.id, seatId: tDraft.task.leadSeatId, role: 'lead' as const };
    const pD = await env.orch.handleMcpTool(leadDCtx, 'propose_staffing', {
      rows: [{
        handle: '临时审查', charter: { responsibility: '审查', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
        model: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' }, permission: 'read_only', access: 'read', checks: [], candidateId: null,
      }],
    }) as { proposalSeq: BoardSeq };
    await env.rpc.call('staffing/decide', { taskId: tDraft.task.id, proposalSeq: pD.proposalSeq, decision: 'approve' });
    const tmpRevId = env.store.seatByHandle(tDraft.task.id, '临时审查')!.id;
    await env.orch.handleMcpTool({ taskId: tDraft.task.id, seatId: tmpRevId, role: 'member' }, 'report_done', { summary: '完成临时审查' });
    const draftBatch = await env.orch.handleMcpTool(leadDCtx, 'submit_field_records', {
      records: [{ seatHandle: '临时审查', summary: '尚未确认的草稿记录' }],
    }) as { records: Array<{ id: FieldRecordId }> };
    await assert.rejects(
      () => env.orch.handleMcpTool(leadDCtx, 'propose_profile_update', {
        profileKey: 'codex::gpt-6.2-astra', rationale: '尝试引用草稿证据',
        ops: [{ op: 'add', kind: 'strengths', text: '不应接受草稿', evidenceRecordIds: [draftBatch.records[0]!.id] }],
      }),
      /须先由用户确认/,
    );
    await assert.rejects(
      () => env.orch.handleMcpTool(lead1Ctx, 'propose_profile_update', {
        profileKey: 'antigravity::gemini-4-neon', rationale: '尝试跨模型借用证据',
        ops: [{ op: 'add', kind: 'strengths', text: '不应接受跨模型证据', evidenceRecordIds: [rec1Id] }],
      }),
      /不能作为 antigravity::gemini-4-neon 的证据/,
    );

    // Attempt to promote directly to stable with only 1 task -> MUST FAIL (distinctTasks >= 2 hard gate)
    await assert.rejects(
      () => env.orch.handleMcpTool(lead1Ctx, 'propose_profile_update', {
        profileKey: 'codex::gpt-6.2-astra',
        rationale: '单任务尝试直接晋升',
        ops: [{ op: 'add', kind: 'strengths', text: '并发缺陷识别准', evidenceRecordIds: [rec1Id], promote: true }],
      }),
      /至少 2 个不同任务/,
    );

    // Add as observation first -> in full_access mode, L3 auto-applies with a rollbackable revision!
    const prop1 = await env.orch.handleMcpTool(lead1Ctx, 'propose_profile_update', {
      profileKey: 'codex::gpt-6.2-astra',
      rationale: '首次观察到并发审查优势',
      ops: [{ op: 'add', kind: 'strengths', text: '并发缺陷识别准', evidenceRecordIds: [rec1Id] }],
    }) as { gateSeq: BoardSeq; status: string; rev: number };
    assert.equal(prop1.status, 'auto_approved');
    assert.equal(prop1.rev, 1);
    const gate1 = env.store.getEvent(t1.task.id, prop1.gateSeq)!;
    assert.equal(gate1.kind, 'gate');
    assert.equal((gate1.payload as ProfileUpdateProposalPayload).status, 'approved');

    // Verify r1 observation claim and scopeNote='单项目验证'
    const afterProp1 = await env.rpc.call('talent/profile', { profileKey: 'codex::gpt-6.2-astra' });
    assert.equal(afterProp1.claims.length, 1);
    assert.equal(afterProp1.claims[0]!.status, 'observation');
    assert.equal(afterProp1.claims[0]!.scopeNote, '单项目验证');
    const claimId = afterProp1.claims[0]!.id;

    // Task 2 (project 2) gives a second confirmed L1 record for the same profileKey
    env.advance(5 * 24 * 60 * 60 * 1000);
    const t2 = await env.orch.createTask({
      title: '任务二', projectDir: dir2,
      lead: { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' }, permission: 'full_access',
    });
    const lead2Ctx = { taskId: t2.task.id, seatId: t2.task.leadSeatId, role: 'lead' as const };
    const s2 = await env.orch.handleMcpTool(lead2Ctx, 'propose_staffing', {
      rows: [{
        handle: '审查乙', charter: { responsibility: '代码审查', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
        model: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'xhigh' }, permission: 'read_only', access: 'read', checks: [], candidateId: null,
      }],
    }) as { seats: Array<{ id: SeatId }> };
    await env.orch.handleMcpTool({ taskId: t2.task.id, seatId: s2.seats[0]!.id, role: 'member' }, 'report_done', { summary: '任务二审查完成' });
    const sub2 = await env.orch.handleMcpTool(lead2Ctx, 'submit_field_records', {
      records: [{ seatHandle: '审查乙', summary: '再次快速抓出事务并发竞态' }],
    }) as { records: Array<{ id: FieldRecordId }> };
    const rec2Id = sub2.records[0]!.id;

    // Promote observation -> stable with evidence from 2 distinct tasks across 2 projects (auto-applied in full_access -> rev 2)
    const prop2 = await env.orch.handleMcpTool(lead2Ctx, 'propose_profile_update', {
      profileKey: 'codex::gpt-6.2-astra',
      rationale: '跨两个不同任务与项目复现',
      ops: [{ op: 'promote', claimId, evidenceRecordIds: [rec2Id] }],
    }) as { gateSeq: BoardSeq; status: string; rev: number };
    assert.equal(prop2.status, 'auto_approved');
    assert.equal(prop2.rev, 2);
    const afterProp2 = await env.rpc.call('talent/profile', { profileKey: 'codex::gpt-6.2-astra' });
    assert.equal(afterProp2.claims[0]!.status, 'stable');
    assert.equal(afterProp2.claims[0]!.distinctTasks, 2);
    assert.equal(afterProp2.claims[0]!.scopeNote, '跨项目验证');

    // New canonicalModelId does NOT inherit claims from old version
    const nextVer = await env.rpc.call('talent/profile', { profileKey: 'codex::gpt-6.3-astra' });
    assert.equal(nextVer.claims.length, 0);

    // Advance clock > 90 days -> claim automatically marked stale!
    env.advance(PROFILE_LIMITS.STALE_AFTER_MS + 60_000);
    const staleDetail = await env.rpc.call('talent/profile', { profileKey: 'codex::gpt-6.2-astra' });
    assert.equal(staleDetail.claims[0]!.status, 'stale');

    // Rollback to rev 1 -> restores observation snapshot as new rev 3
    const rolled = await env.rpc.call('talent/rollbackProfileRevision', { profileKey: 'codex::gpt-6.2-astra', rev: 1 });
    assert.equal(rolled.rev, 3);
    assert.equal(rolled.restoredFromRev, 1);
    assert.deepEqual(rolled.claims[0]!.evidenceRecordIds, [rec1Id]);

    // One-click undo (fieldRecord/revoke) on rec1Id -> L2 drops rec1, L3 claim loses its only evidence and auto-archives, mirror updates
    const revoked = await env.rpc.call('fieldRecord/revoke', { recordIds: [rec1Id], reason: '测试一键撤销' });
    assert.equal(revoked.revoked.length, 1);
    assert.equal(revoked.revoked[0]!.status, 'revoked');
    assert.deepEqual(revoked.affectedProfiles, ['codex::gpt-6.2-astra']);

    const afterUndo = await env.rpc.call('talent/profile', { profileKey: 'codex::gpt-6.2-astra' });
    assert.equal(afterUndo.totals.records, 1); // only rec2 remains
    assert.equal(afterUndo.claims[0]!.status, 'archived'); // cascaded archive on empty evidence
    assert.ok((env.store.getEvent(t1.task.id, sub1.seq)!.payload as FieldRecordAutoConfirmedPayload).revokedAt);
    assert.ok(!fs.readFileSync(env.rosterPath, 'utf8').includes('并发锁审查敏锐'));
    void s1;
  } finally {
    await env.cleanup();
  }
});

test('M1: unified closingChecklist (brainstorm reveal, readonly report_done, archiveTask never wakes lead) & check_resources compact profile', async () => {
  const env = makeRealEnv({
    initialRoster: INITIAL_ROSTER,
    models: {
      antigravity: [
        { modelId: 'gemini-4-neon-high', label: 'Gemini 4 Neon High', efforts: ['high'], isDefault: true },
        { modelId: 'gemini-4-flash', label: 'Gemini 4 Flash', efforts: ['low'], isDefault: false },
      ],
      codex: [{ modelId: 'gpt-6.2-astra', label: 'GPT-6.2 Astra', efforts: ['high'], isDefault: true }],
      'claude-code': [{ modelId: 'claude-opus-5-5', label: 'Claude Opus 5.5', efforts: ['high'], isDefault: true }],
    },
  });
  try {
    env.roster.syncFromFile();
    const created = await env.orch.createTask({
      title: '无合入脑暴与只读收尾',
      projectDir: null,
      lead: { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' },
      permission: 'full_access',
    });
    const taskId = created.task.id;
    const leadId = created.task.leadSeatId;
    const leadCtx = { taskId, seatId: leadId, role: 'lead' as const };

    const staffed = await env.orch.handleMcpTool(leadCtx, 'propose_staffing', {
      rows: [
        {
          handle: '架构师甲', charter: { responsibility: '架构设计', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
          model: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' }, permission: 'read_only', access: 'read', checks: [], candidateId: null,
        },
        {
          handle: '架构师乙', charter: { responsibility: '方案设计', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
          model: { backend: 'antigravity', modelId: 'gemini-4-neon-high', effort: null }, permission: 'read_only', access: 'read', checks: [], candidateId: null,
        },
      ],
    }) as { seats: Array<{ id: SeatId; handle: string }> };
    const aId = staffed.seats[0]!.id;
    const bId = staffed.seats[1]!.id;

    // 1. Brainstorm reveal attaches a lightweight closing_checklist to the same lead delivery batch (no duplicate)
    await env.orch.handleMcpTool(leadCtx, 'start_brainstorm', { topic: '设计方案', participants: ['架构师甲', '架构师乙'] });
    await env.orch.handleMcpTool({ taskId, seatId: aId, role: 'member' }, 'submit_brainstorm', { draft: '方案甲详情' });
    await env.orch.handleMcpTool({ taskId, seatId: bId, role: 'member' }, 'submit_brainstorm', { draft: '方案乙详情' });

    const hintsAfterBs = env.store.kernelEventsOfType(taskId, 'closing_checklist');
    assert.equal(hintsAfterBs.length, 1);
    assert.equal(hintsAfterBs[0]!.payload.trigger, 'brainstorm');

    // Read-only report_done for the same already-reminded segments must NOT duplicate closing_checklist
    await env.orch.handleMcpTool({ taskId, seatId: aId, role: 'member' }, 'report_done', { summary: '补充完成汇报' });
    assert.equal(env.store.kernelEventsOfType(taskId, 'closing_checklist').length, 1);

    // Record L1 for astra so check_resources shows empirical profile, while gemini-4-neon shows 1-line prior, gemini-4-flash shows 无实测
    const submittedL1 = await env.orch.handleMcpTool(leadCtx, 'submit_field_records', {
      records: [{ seatHandle: '架构师甲', roleCategory: 'design', summary: '架构方案落地性强，权衡克制' }],
    }) as {
      mode: string;
      l3ReviewCandidates?: Array<{ profileKey: string; confirmedRecords: number; distinctTasks: number; activeClaims: number; uncitedConfirmed: number }>;
      profileUpdateHint?: string;
    };
    assert.equal(submittedL1.mode, 'auto_confirmed');
    assert.equal(submittedL1.l3ReviewCandidates?.length, 1);
    assert.equal(submittedL1.l3ReviewCandidates?.[0]?.profileKey, 'codex::gpt-6.2-astra');
    assert.equal(submittedL1.l3ReviewCandidates?.[0]?.uncitedConfirmed, 1);
    assert.match(submittedL1.profileUpdateHint ?? '', /propose_profile_update/);

    // 2. check_resources compact profile (default true) vs includeProfiles: false
    const resDefault = await env.orch.handleMcpTool(leadCtx, 'check_resources', { refresh: false }) as {
      backends: Array<{ backend: BackendKind; models: Array<{ modelId: string; profile?: string }> }>;
    };
    const astraModel = resDefault.backends.find((b) => b.backend === 'codex')!.models[0]!;
    assert.ok(astraModel.profile);
    assert.match(astraModel.profile, /实测1条\/1任务/);
    assert.match(astraModel.profile, /设计/);

    const neonModel = resDefault.backends.find((b) => b.backend === 'antigravity')!.models.find((m) => m.modelId === 'gemini-4-neon-high')!;
    assert.match(neonModel.profile ?? '', /无实测｜先验：/);

    const flashModel = resDefault.backends.find((b) => b.backend === 'antigravity')!.models.find((m) => m.modelId === 'gemini-4-flash')!;
    assert.equal(flashModel.profile, '无实测');

    const resNoProfiles = await env.orch.handleMcpTool(leadCtx, 'check_resources', { refresh: false, includeProfiles: false }) as {
      backends: Array<{ backend: BackendKind; models: Array<{ modelId: string; profile?: string }> }>;
    };
    assert.equal(resNoProfiles.backends.find((b) => b.backend === 'codex')!.models[0]!.profile, undefined);

    // 3. talent_profile_get returns detailed slices & recent records on demand
    const detail = await env.orch.handleMcpTool(leadCtx, 'talent_profile_get', { profileKey: 'codex::gpt-6.2-astra' }) as {
      profileKey: string; totals: { records: number }; recentRecords: Array<{ summary: string }>;
    };
    assert.equal(detail.profileKey, 'codex::gpt-6.2-astra');
    assert.equal(detail.totals.records, 1);
    assert.equal(detail.recentRecords[0]!.summary, '架构方案落地性强，权衡克制');

    // 4. archiveTask MUST NEVER emit closing_checklist or insert a new delivery for the lead
    const t3 = await env.orch.createTask({
      title: '归档不唤醒主控验证', projectDir: null,
      lead: { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' }, permission: 'full_access',
    });
    const lead3Ctx = { taskId: t3.task.id, seatId: t3.task.leadSeatId, role: 'lead' as const };
    const s3 = await env.orch.handleMcpTool(lead3Ctx, 'propose_staffing', {
      rows: [{
        handle: '调研员', charter: { responsibility: '调研', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
        model: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' }, permission: 'read_only', access: 'read', checks: [], candidateId: null,
      }],
    }) as { seats: Array<{ id: SeatId }> };
    const deliveriesBeforeArchive = env.store.deliveriesFor(t3.task.id, t3.task.leadSeatId, ['pending', 'delivered']).length;
    const headBeforeArchive = env.store.headSeq(t3.task.id);
    await env.orch.archiveTask(t3.task.id);
    assert.equal(env.store.headSeq(t3.task.id), headBeforeArchive);
    assert.equal(env.store.deliveriesFor(t3.task.id, t3.task.leadSeatId, ['pending', 'delivered']).length, deliveriesBeforeArchive);
    assert.equal(env.store.kernelEventsOfType(t3.task.id, 'closing_checklist').length, 0);
    assert.equal(canonicalModelId('gemini-4-neon-xhigh'), 'gemini-4-neon');
    assert.equal(profileKeyOf('antigravity', 'gemini-4-neon-high'), 'antigravity::gemini-4-neon');
    void s3;
  } finally {
    await env.cleanup();
  }
});

test('R1 regressions: same-model L1 guard, generic absolute path + legacy draft confirmation guard, substantive work gate', async () => {
  const env = makeRealEnv({ initialRoster: INITIAL_ROSTER });
  try {
    const created = await env.orch.createTask({
      title: '自评与路径与准入回归', projectDir: null,
      lead: { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' }, permission: 'full_access',
    });
    const taskId = created.task.id;
    const leadCtx = { taskId, seatId: created.task.leadSeatId, role: 'lead' as const };

    const staffed = await env.orch.handleMcpTool(leadCtx, 'propose_staffing', {
      rows: [
        {
          handle: '同模型成员', charter: { responsibility: '实现', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
          model: { backend: 'claude-code', modelId: 'claude-opus-5-5-medium', effort: null }, permission: 'read_only', access: 'read', checks: [], candidateId: null,
        },
        {
          handle: '空干活成员', charter: { responsibility: '审查', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
          model: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' }, permission: 'read_only', access: 'read', checks: [], candidateId: null,
        },
      ],
    }) as { seats: Array<{ id: SeatId; handle: string }> };
    const sameModelId = staffed.seats.find((s) => s.handle === '同模型成员')!.id;
    const idleMemberId = staffed.seats.find((s) => s.handle === '空干活成员')!.id;

    // Substantive work gate: lead cannot submit L1 for a seat that did no work; userCreate still works
    await assert.rejects(
      () => env.orch.handleMcpTool(leadCtx, 'submit_field_records', { records: [{ seatHandle: '空干活成员', summary: '试图刷一条记录' }] }),
      /尚无实质工作/,
    );
    const userOk = await env.rpc.call('fieldRecord/userCreate', { taskId, seatId: idleMemberId, summary: '用户手工补充评价' });
    assert.equal(userOk.status, 'confirmed');

    // Same-model member IS allowed once it has substantive work (only the lead seat itself is blocked)
    await env.orch.handleMcpTool({ taskId, seatId: sameModelId, role: 'member' }, 'report_done', { summary: '同模型成员完成调研' });
    const sameModelSub = await env.orch.handleMcpTool(leadCtx, 'submit_field_records', {
      records: [{ seatHandle: '同模型成员', summary: '规格明确时一次完成调研，未出现明显返工' }],
    }) as { records: Array<{ id: string; status: string; profileKey: string }> };
    assert.equal(sameModelSub.records[0]!.status, 'confirmed');
    assert.equal(sameModelSub.records[0]!.profileKey, 'claude-code::claude-opus-5-5');
    // User can also evaluate the same-model member
    const userSameModel = await env.rpc.call('fieldRecord/userCreate', { taskId, seatId: sameModelId, summary: '用户评价同模型成员稳定' });
    assert.equal(userSameModel.evaluator, 'user');

    // Generic absolute paths (outside fixed dir allowlist, with or without leading space) must be blocked
    await env.orch.handleMcpTool({ taskId, seatId: idleMemberId, role: 'member' }, 'report_done', { summary: '现在有实质工作' });
    for (const badPath of ['查看 /data/demo/readme 后定位问题', '查看/data/demo/readme后定位问题', '读取/custom/path/file失败']) {
      await assert.rejects(
        () => env.orch.handleMcpTool(leadCtx, 'submit_field_records', { records: [{ seatHandle: '空干活成员', summary: badPath }] }),
        /本地绝对路径/,
      );
    }

    // Legacy dirty draft already in DB: confirming WITHOUT edits MUST still reject path leakage
    const cand = env.store.candidates()[0]!;
    const legacyDraftId = 'fr_legacy_dirty_1' as FieldRecordId;
    env.store.insertFieldRecord({
      id: legacyDraftId, candidateId: cand.id, taskId, seatHandle: '空干活成员',
      summary: '升级前草稿包含 /data/demo/readme 路径',
      metrics: { reviewRounds: null, blockersRaised: null, blockersUpheld: null, wallMinutes: null, outputTokens: null },
      confirmedByUser: false, status: 'draft', createdAt: env.now(),
    });
    assert.throws(() => env.roster.confirmFieldRecord(legacyDraftId), /本地绝对路径/);
    // Confirming with clean edits succeeds
    const cleaned = env.roster.confirmFieldRecord(legacyDraftId, { summary: '改写后的干净模型行为摘要' });
    assert.equal(cleaned.status, 'confirmed');
  } finally {
    await env.cleanup();
  }
});

test('R1 regressions: revoke+rollback reconcile, concurrent L3 baseRev conflict, projectless scopeNote & compact profile budget', async () => {
  const env = makeRealEnv({
    initialRoster: INITIAL_ROSTER,
    models: {
      codex: [{ modelId: 'gpt-6.2-astra', label: 'GPT-6.2 Astra', efforts: ['high'], isDefault: true }],
    },
  });
  try {
    // Two projectless tasks (projectDir = null) must NOT count as distinctProjects=2 or '跨项目验证'
    const mkTask = async (title: string, handle: string) => {
      const t = await env.orch.createTask({
        title, projectDir: null,
        lead: { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' }, permission: 'full_access',
      });
      const lCtx = { taskId: t.task.id, seatId: t.task.leadSeatId, role: 'lead' as const };
      const st = await env.orch.handleMcpTool(lCtx, 'propose_staffing', {
        rows: [{
          handle, charter: { responsibility: '审查', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
          model: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' }, permission: 'read_only', access: 'read', checks: [], candidateId: null,
        }],
      }) as { seats: Array<{ id: SeatId }> };
      await env.orch.handleMcpTool({ taskId: t.task.id, seatId: st.seats[0]!.id, role: 'member' }, 'report_done', { summary: '完成无项目只读审查' });
      const sub = await env.orch.handleMcpTool(lCtx, 'submit_field_records', {
        records: [{ seatHandle: handle, summary: '定位并发竞态与边界清晰' }],
      }) as { records: Array<{ id: FieldRecordId }> };
      return { taskId: t.task.id, lCtx, recId: sub.records[0]!.id };
    };
    const t1 = await mkTask('无项目任务一', '审一');
    const t2 = await mkTask('无项目任务二', '审二');

    // Approve stable claim across 2 projectless tasks (auto-applied in full_access -> rev 1)
    const pStable = await env.orch.handleMcpTool(t2.lCtx, 'propose_profile_update', {
      profileKey: 'codex::gpt-6.2-astra', rationale: '两任务复现',
      ops: [{ op: 'add', kind: 'strengths', text: '定位竞态准确', evidenceRecordIds: [t1.recId, t2.recId], promote: true }],
    }) as { gateSeq: BoardSeq; status: string; rev: number };
    assert.equal(pStable.status, 'auto_approved');
    assert.equal(pStable.rev, 1);
    const profSummary = await env.rpc.call('talent/profile', { profileKey: 'codex::gpt-6.2-astra' });
    assert.equal(profSummary.claims[0]!.status, 'stable');
    assert.equal(profSummary.claims[0]!.scopeNote, null); // projectDir=null must NOT claim 跨项目验证!
    assert.equal(profSummary.totals.distinctProjects, 0);
    const claimId = profSummary.claims[0]!.id;

    // Switch t2 lead to auto_edit so proposals require user approval, then test concurrent baseRev=1 conflict
    await env.rpc.call('seat/setPermission', { taskId: t2.taskId, seatId: t2.lCtx.seatId, permission: 'auto_edit' });
    const propA = await env.orch.handleMcpTool(t2.lCtx, 'propose_profile_update', {
      profileKey: 'codex::gpt-6.2-astra', rationale: '提议甲润色',
      ops: [{ op: 'update', claimId, text: '独立改进甲' }],
    }) as { gateSeq: BoardSeq };
    const propB = await env.orch.handleMcpTool(t2.lCtx, 'propose_profile_update', {
      profileKey: 'codex::gpt-6.2-astra', rationale: '提议乙润色',
      ops: [{ op: 'update', claimId, text: '独立改进乙' }],
    }) as { gateSeq: BoardSeq };
    const decB = await env.rpc.call('talent/decideProfileProposal', { taskId: t2.taskId, gateSeq: propB.gateSeq, decision: 'approve' });
    assert.equal(decB.rev, 2);
    assert.equal(decB.claims[0]!.text, '独立改进乙');
    await assert.rejects(
      () => env.rpc.call('talent/decideProfileProposal', { taskId: t2.taskId, gateSeq: propA.gateSeq, decision: 'approve' }),
      /已更新至 r2.*旧差异已过时/,
    );
    // Proposal B's approved text remains intact
    assert.equal((await env.rpc.call('talent/profile', { profileKey: 'codex::gpt-6.2-astra' })).claims[0]!.text, '独立改进乙');

    // Revoke t1.recId -> claim drops from stable to observation (r3). Rolling back to r2 MUST NOT resurrect revoked evidence or stable!
    await env.rpc.call('fieldRecord/revoke', { recordIds: [t1.recId] });
    const afterRevoke = await env.rpc.call('talent/profile', { profileKey: 'codex::gpt-6.2-astra' });
    assert.equal(afterRevoke.claims[0]!.status, 'observation');
    const rolled = await env.rpc.call('talent/rollbackProfileRevision', { profileKey: 'codex::gpt-6.2-astra', rev: 2 });
    assert.equal(rolled.claims[0]!.status, 'observation');
    assert.deepEqual(rolled.claims[0]!.evidenceRecordIds, [t2.recId]);

    // Compact profile budget: 2x60-char strengths + 2x60-char weaknesses + 1x60-char caution -> check_resources line <= 110 chars
    const long60 = (prefix: string) => `${prefix}${'稳健可靠细致全面深入高效准确清晰简洁扎实'.repeat(4)}`.slice(0, 60);
    const pBudget = await env.orch.handleMcpTool(t2.lCtx, 'propose_profile_update', {
      profileKey: 'codex::gpt-6.2-astra', rationale: '填充长条款验证预算',
      ops: [
        { op: 'add', kind: 'strengths', text: long60('长擅长甲'), evidenceRecordIds: [t2.recId] },
        { op: 'add', kind: 'weaknesses', text: long60('长短板甲'), evidenceRecordIds: [t2.recId] },
        { op: 'add', kind: 'weaknesses', text: long60('长短板乙'), evidenceRecordIds: [t2.recId] },
        { op: 'add', kind: 'cautions', text: long60('长慎用甲'), evidenceRecordIds: [t2.recId] },
      ],
    }) as { gateSeq: BoardSeq };
    await env.rpc.call('talent/decideProfileProposal', { taskId: t2.taskId, gateSeq: pBudget.gateSeq, decision: 'approve' });
    const checked = await env.orch.handleMcpTool(t2.lCtx, 'check_resources', { refresh: false }) as {
      backends: Array<{ backend: BackendKind; models: Array<{ modelId: string; profile?: string }> }>;
    };
    const line = checked.backends.find((b) => b.backend === 'codex')!.models[0]!.profile!;
    assert.ok([...line].length <= 110, `expected compact profile <= 110 chars, got ${[...line].length}: ${line}`);
  } finally {
    await env.cleanup();
  }
});

test('R1 regressions: per-segment L2 dedup, upgraded legacy switch, per-segment outputTokens, per-delivery mixed exclusion & live turn span', async () => {
  const env = makeRealEnv({ initialRoster: INITIAL_ROSTER });
  try {
    const repoDir = path.join(env.tmpDir, 'gamma-repo');
    await initGitRepo(repoDir);
    const created = await env.orch.createTask({
      title: '段级指标回归', projectDir: repoDir,
      lead: { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' }, permission: 'full_access',
    });
    const taskId = created.task.id;
    const leadCtx = { taskId, seatId: created.task.leadSeatId, role: 'lead' as const };

    const staffed = await env.orch.handleMcpTool(leadCtx, 'propose_staffing', {
      rows: [
        {
          handle: '全栈', charter: { responsibility: '实现', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
          model: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' }, permission: 'auto_edit', access: 'write', checks: [], candidateId: null,
        },
        {
          handle: '复核', charter: { responsibility: '审查', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
          model: { backend: 'antigravity', modelId: 'gemini-4-neon', effort: 'high' }, permission: 'read_only', access: 'read', checks: ['全栈'], candidateId: null,
        },
        {
          handle: '只读一', charter: { responsibility: '分析', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
          model: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'medium' }, permission: 'read_only', access: 'read', checks: [], candidateId: null,
        },
      ],
    }) as { seats: Array<{ id: SeatId; handle: string }> };
    const devId = staffed.seats.find((s) => s.handle === '全栈')!.id;
    const revId = staffed.seats.find((s) => s.handle === '复核')!.id;
    const roId = staffed.seats.find((s) => s.handle === '只读一')!.id;
    const devCtx = { taskId, seatId: devId, role: 'member' as const };
    const revCtx = { taskId, seatId: revId, role: 'member' as const };
    const roCtx = { taskId, seatId: roId, role: 'member' as const };

    // 1. Live turn span included on report_done before turn_end (blocker #16) & per-segment output tokens on live switch (blocker #11)
    await env.orch.handleMcpTool(leadCtx, 'assign', { seatHandle: '只读一', brief: '做方案分析' });
    for (let i = 0; i < 100 && env.codex.sent.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    const roHandle = env.codex.sent.at(-1)!.handle;
    env.advance(2 * 60_000);
    // Emit report_done WHILE the turn is still running (ended_at is still NULL)
    await env.orch.handleMcpTool(roCtx, 'report_done', { summary: '分析完毕' });
    const roSeg1 = env.store.segmentsOfSeat(taskId, roId)[0]!;
    const subRo = await env.orch.handleMcpTool(leadCtx, 'submit_field_records', {
      records: [{ seatHandle: '只读一', segmentId: roSeg1.id, summary: '分析结论简洁准确' }],
    }) as { records: Array<{ id: FieldRecordId }> };
    assert.equal(env.store.fieldRecord(subRo.records[0]!.id)!.metrics.activeWorkMinutes, 2);

    // Finish turn A with 100 output tokens, live-switch to xhigh on the SAME codex session, run turn B with 200 output tokens
    env.codex.finish(roHandle, 'end_turn', { inputTokens: 100, cachedInputTokens: null, cacheWriteTokens: null, outputTokens: 100, reasoningTokens: null });
    for (let i = 0; i < 100 && env.store.getSeat(taskId, roId)!.runtime !== 'idle'; i++) await new Promise((r) => setTimeout(r, 20));
    await env.orch.handleMcpTool(leadCtx, 'switch_model', { seatHandle: '只读一', backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'xhigh' });
    const roSeg2 = env.store.segmentsOfSeat(taskId, roId)[1]!;
    await env.orch.handleMcpTool(leadCtx, 'assign', { seatHandle: '只读一', brief: '高档深度复核' });
    for (let i = 0; i < 100 && env.codex.sent.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
    env.codex.finish(env.codex.sent.at(-1)!.handle, 'end_turn', { inputTokens: 200, cachedInputTokens: null, cacheWriteTokens: null, outputTokens: 200, reasoningTokens: null });
    for (let i = 0; i < 100 && env.store.getSeat(taskId, roId)!.runtime !== 'idle'; i++) await new Promise((r) => setTimeout(r, 20));
    await env.orch.handleMcpTool(roCtx, 'report_done', { summary: '高档复核完成' });
    const subRo2 = await env.orch.handleMcpTool(leadCtx, 'submit_field_records', {
      records: [{ seatHandle: '只读一', segmentId: roSeg2.id, summary: '高档推理透彻' }],
    }) as { records: Array<{ id: FieldRecordId }> };
    assert.equal(env.store.segmentOutputTokens(roSeg1.id), 100);
    assert.equal(env.store.fieldRecord(subRo2.records[0]!.id)!.metrics.outputTokens, 200);

    // Multi-evaluator dedup on the SAME segment (blocker #6): adding 2 user records on roSeg1 must NOT multiply activeWorkMinutes!
    await env.rpc.call('fieldRecord/userCreate', { taskId, seatId: roId, segmentId: roSeg1.id, summary: '用户补充评价一' });
    await env.rpc.call('fieldRecord/userCreate', { taskId, seatId: roId, segmentId: roSeg1.id, summary: '用户补充评价二' });
    const astraProf1 = await env.rpc.call('talent/profile', { profileKey: 'codex::gpt-6.2-astra' });
    const medSlice = astraProf1.slices.find((s) => s.effort === 'medium')!;
    assert.equal(medSlice.records, 3);
    assert.equal(medSlice.activeWorkMinutes, 2); // counted ONCE, NOT 6!

    // 2. Per-delivery mixed exclusion (blocker #12): dev completes delivery A cleanly, then starts delivery B and switches mid-delivery
    const devSeg1 = env.store.segmentsOfSeat(taskId, devId)[0]!;
    const asgClean = await env.orch.handleMcpTool(leadCtx, 'assign', { seatHandle: '全栈', brief: '独立交付甲', checkers: ['复核'] }) as { assignment: { id: AssignmentId } };
    const devWt = env.store.worktree(taskId, devId)!;
    env.advance(60_000);
    fs.writeFileSync(path.join(devWt.path, 'clean.txt'), 'ok\n', 'utf8');
    const subClean = await env.orch.handleMcpTool(devCtx, 'submit_for_review', { assignmentId: asgClean.assignment.id, summary: '独立交付甲' }) as { deliverySha: string };
    env.advance(60_000);
    await env.orch.handleMcpTool(revCtx, 'review_verdict', { assignmentId: asgClean.assignment.id, round: 1, reviewedSha: subClean.deliverySha, verdict: 'approve', blockers: [], suggestions: [] });
    await env.orch.handleMcpTool(leadCtx, 'accept_and_merge', { assignmentId: asgClean.assignment.id });

    // Delivery B starts under devSeg1, then switches model mid-delivery to antigravity
    env.advance(60_000);
    const asgMix = await env.orch.handleMcpTool(leadCtx, 'assign', { seatHandle: '全栈', brief: '接力交付乙', checkers: ['复核'] }) as { assignment: { id: AssignmentId } };
    env.advance(60_000);
    fs.writeFileSync(path.join(devWt.path, 'mix.txt'), 'v1\n', 'utf8');
    const subMix1 = await env.orch.handleMcpTool(devCtx, 'submit_for_review', { assignmentId: asgMix.assignment.id, summary: '接力初版' }) as { deliverySha: string };
    env.advance(60_000);
    await env.orch.handleMcpTool(revCtx, 'review_verdict', {
      assignmentId: asgMix.assignment.id, round: 1, reviewedSha: subMix1.deliverySha, verdict: 'changes_requested',
      blockers: [{ file: 'mix.txt', line: 1, repro: 'r', why: '补细节' }], suggestions: [],
    });
    env.advance(60_000);
    await env.orch.handleMcpTool(leadCtx, 'switch_model', { seatHandle: '全栈', backend: 'antigravity', modelId: 'gemini-4-neon', effort: 'medium' });
    env.advance(60_000);
    fs.writeFileSync(path.join(devWt.path, 'mix.txt'), 'v2\n', 'utf8');
    const subMix2 = await env.orch.handleMcpTool(devCtx, 'submit_for_review', { assignmentId: asgMix.assignment.id, summary: '接力修复' }) as { deliverySha: string };
    env.advance(60_000);
    await env.orch.handleMcpTool(revCtx, 'review_verdict', { assignmentId: asgMix.assignment.id, round: 2, reviewedSha: subMix2.deliverySha, verdict: 'approve', blockers: [], suggestions: [] });
    await env.orch.handleMcpTool(leadCtx, 'accept_and_merge', { assignmentId: asgMix.assignment.id });

    const subDev = await env.orch.handleMcpTool(leadCtx, 'submit_field_records', {
      records: [{ seatHandle: '全栈', segmentId: devSeg1.id, summary: '独立交付一次过，第二项中途切换' }],
    }) as { records: Array<{ id: FieldRecordId }> };
    const devRec = env.store.fieldRecord(subDev.records[0]!.id)!;
    assert.equal(devRec.attributionQuality, 'clean');
    assert.equal(devRec.metrics.deliveries, 1);
    assert.equal(devRec.metrics.firstPassDeliveries, 1);
    assert.equal(devRec.metrics.mixedDeliveries, 1);
    const astraProf2 = await env.rpc.call('talent/profile', { profileKey: 'codex::gpt-6.2-astra' });
    const highImpl = astraProf2.slices.find((s) => s.effort === 'high' && s.roleCategory === 'impl')!;
    assert.equal(highImpl.deliveries, 1);
    assert.equal(highImpl.firstPassDeliveries, 1);
    assert.equal(highImpl.mixedExcluded, 1);

    // 3. Upgraded legacy seat with NO segments yet: calling switch_model directly MUST backfill closed legacy segment (blocker #10)
    env.store.kernelDb.run('DELETE FROM seat_model_segments WHERE task_id = ? AND seat_id = ?', taskId, revId);
    assert.equal(env.store.segmentsOfSeat(taskId, revId).length, 0);
    env.advance(60_000);
    await env.orch.handleMcpTool(leadCtx, 'switch_model', { seatHandle: '复核', backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' });
    const revSegs = env.store.segmentsOfSeat(taskId, revId);
    assert.equal(revSegs.length, 2);
    assert.equal(revSegs[0]!.reason, 'legacy');
    assert.equal(revSegs[0]!.profileKey, 'antigravity::gemini-4-neon');
    assert.ok(revSegs[0]!.endedAt !== null);
    assert.equal(revSegs[1]!.reason, 'switch');
    // The pre-switch reviews are still traceable on the backfilled legacy segment!
    const reports = env.orch.talent.segmentReports(env.store.getTask(taskId)!);
    assert.ok(reports.some((r) => r.segment.id === revSegs[0]!.id && (r.result.metrics.verdictsGiven ?? 0) >= 3));
  } finally {
    await env.cleanup();
  }
});

test('R1 regressions: legacy roster dedup on revoke, import never overwrites unimported edits, draft retry confounders & ask->full_access sync, readonly 2-seat closing', async () => {
  const legacyLine = '- 2026-12-03 | 旧任务 | 审查官 | gpt-6.2-astra（high） | 抓真并发缺陷准';
  const env = makeRealEnv({ initialRoster: `${INITIAL_ROSTER}\n## 实测记录\n\n${legacyLine}\n` });
  try {
    env.roster.syncFromFile();
    const cand = env.store.candidates().find((c) => c.model.modelId === 'gpt-6.2-astra')!;
    // 1. Upgraded legacy record present in BOTH SQLite and roster.md (blocker #7)
    const legacyDbId = 'fr_legacy_upgraded' as FieldRecordId;
    env.store.insertFieldRecord({
      id: legacyDbId, candidateId: cand.id, taskId: null, seatHandle: '审查官', summary: '抓真并发缺陷准',
      metrics: { reviewRounds: null, blockersRaised: null, blockersUpheld: null, wallMinutes: null, outputTokens: null },
      confirmedByUser: true, status: 'confirmed', createdAt: Date.UTC(2026, 11, 3),
    });
    const listBefore = await env.rpc.call('fieldRecord/list', {});
    const matchingBefore = listBefore.filter((r) => r.summary === '抓真并发缺陷准');
    assert.equal(matchingBefore.length, 1);
    assert.equal(matchingBefore[0]!.id, legacyDbId);
    // Revoke DB record -> MUST NOT resurrect as fr_roster_ from roster.md!
    await env.rpc.call('fieldRecord/revoke', { recordIds: [legacyDbId] });
    const listAfterRevoke = await env.rpc.call('fieldRecord/list', {});
    assert.equal(listAfterRevoke.filter((r) => r.summary === '抓真并发缺陷准').length, 0);

    // 2. Ask mode draft retry updates confounders + ask->full_access upgrades draft AND resolves old gate (blocker #9)
    //    AND pure read-only 2-seat positive closing_checklist trigger (suggestion)
    const created = await env.orch.createTask({
      title: '只读与草稿切换回归', projectDir: null,
      lead: { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' }, permission: 'ask',
    });
    const taskId = created.task.id;
    const leadCtx = { taskId, seatId: created.task.leadSeatId, role: 'lead' as const };
    const prop = await env.orch.handleMcpTool(leadCtx, 'propose_staffing', {
      rows: [
        {
          handle: '调研甲', charter: { responsibility: '调研', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
          model: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' }, permission: 'read_only', access: 'read', checks: [], candidateId: null,
        },
        {
          handle: '调研乙', charter: { responsibility: '调研', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
          model: { backend: 'antigravity', modelId: 'gemini-4-neon', effort: 'high' }, permission: 'read_only', access: 'read', checks: [], candidateId: null,
        },
      ],
    }) as { proposalSeq: BoardSeq };
    await env.rpc.call('staffing/decide', { taskId, proposalSeq: prop.proposalSeq, decision: 'approve' });
    const seatA = env.store.seatByHandle(taskId, '调研甲')!;
    const seatB = env.store.seatByHandle(taskId, '调研乙')!;

    await env.orch.handleMcpTool(leadCtx, 'assign', { seatHandle: '调研甲', brief: '只读调研甲' });
    await env.orch.handleMcpTool(leadCtx, 'assign', { seatHandle: '调研乙', brief: '只读调研乙' });
    // First read-only seat reports done -> second seat still open -> no closing_checklist yet
    await env.orch.handleMcpTool({ taskId, seatId: seatA.id, role: 'member' }, 'report_done', { summary: '甲调研完成' });
    assert.equal(env.store.kernelEventsOfType(taskId, 'closing_checklist').length, 0);
    // Second read-only seat reports done -> all read-only assignments reported -> closing_checklist fires!
    await env.orch.handleMcpTool({ taskId, seatId: seatB.id, role: 'member' }, 'report_done', { summary: '乙调研完成' });
    const hints = env.store.kernelEventsOfType(taskId, 'closing_checklist');
    assert.equal(hints.length, 1);
    assert.equal(hints[0]!.payload.trigger, 'readonly_done');

    // Draft under ask mode without confounders, then retry WITH confounders -> confounders updated!
    const d1 = await env.orch.handleMcpTool(leadCtx, 'submit_field_records', {
      records: [{ seatHandle: '调研甲', summary: '初版评价' }],
    }) as { seq: BoardSeq; records: Array<{ id: FieldRecordId }> };
    const gateSeq = d1.seq;
    const recAId = d1.records[0]!.id;
    assert.deepEqual(env.store.fieldRecord(recAId)!.confounders, []);

    await env.orch.handleMcpTool(leadCtx, 'submit_field_records', {
      records: [{ seatHandle: '调研甲', summary: '补充环境干扰说明', confounders: ['env_infra'] }],
    });
    assert.deepEqual(env.store.fieldRecord(recAId)!.confounders, ['env_infra']);

    // Switch lead to full_access and resubmit -> DB confirmed AND old batch gate resolved!
    await env.rpc.call('seat/setPermission', { taskId, seatId: created.task.leadSeatId, permission: 'full_access', confirmFullAccess: true });
    await env.orch.handleMcpTool(leadCtx, 'submit_field_records', {
      records: [{ seatHandle: '调研甲', summary: '最终确认摘要', confounders: ['env_infra'] }],
    });
    assert.equal(env.store.fieldRecord(recAId)!.status, 'confirmed');
    const oldGate = env.store.getEvent(taskId, gateSeq)!.payload as FieldRecordBatchGatePayload;
    assert.equal(oldGate.status, 'resolved');
    assert.equal(oldGate.records[0]!.status, 'confirmed');

    // 3. Mirror import safety (blocker #8): hand-editing profiles block -> import MUST keep file untouched & conflict state!
    const beforeEdit = fs.readFileSync(env.rosterPath, 'utf8');
    const editedProfiles = beforeEdit.replace('## 模型实测画像（SwarmIDE 内核托管区块，请勿手改；修改请在应用内操作）', '## 用户手工修改的画像标题');
    fs.writeFileSync(env.rosterPath, editedProfiles, 'utf8');
    // Trigger conflict via another record
    await env.orch.handleMcpTool(leadCtx, 'submit_field_records', {
      records: [{ seatHandle: '调研乙', summary: '方案视角清晰' }],
    });
    assert.equal(fs.readFileSync(env.rosterPath, 'utf8'), editedProfiles);

    const impProfiles = await env.rpc.call('talent/resolveMirrorConflict', { strategy: 'import' });
    assert.equal(impProfiles.mirror.state, 'conflict');
    assert.ok(impProfiles.skipped.some((s) => s.includes('profiles')));
    assert.equal(fs.readFileSync(env.rosterPath, 'utf8'), editedProfiles); // user edit preserved!

    // Also test records edit failing validation -> import MUST keep file untouched & conflict state!
    const badRecordEdit = beforeEdit.replace('最终确认摘要', '含绝对路径 /data/demo/secret 不可导入');
    fs.writeFileSync(env.rosterPath, badRecordEdit, 'utf8');
    const impBadRec = await env.rpc.call('talent/resolveMirrorConflict', { strategy: 'import' });
    assert.equal(impBadRec.mirror.state, 'conflict');
    assert.ok(impBadRec.skipped.length > 0);
    assert.equal(fs.readFileSync(env.rosterPath, 'utf8'), badRecordEdit);

    // Explicit overwrite clears conflict and re-renders cleanly
    const overwritten = await env.rpc.call('talent/resolveMirrorConflict', { strategy: 'overwrite' });
    assert.equal(overwritten.mirror.state, 'synced');
    assert.ok(fs.readFileSync(env.rosterPath, 'utf8').includes('方案视角清晰'));
  } finally {
    await env.cleanup();
  }
});

test('R2 regressions: mixed heading+summary import guard, immutable legacy source dedup, CJK path/2-char project guard, mid-turn model pinning, 90d mirror staleness refresh & unreported null outputTokens', async () => {
  const start = Date.UTC(2026, 0, 1, 10, 0, 0);
  const legacySame = '- 2026-12-03 | 旧任务 | 审查官 | gpt-6.2-astra（high） | 抓真并发缺陷准';
  const legacyDistinct = '- 2026-11-01 | 另任务 | 审查官 | gemini-4-neon（high） | 抓真并发缺陷准';
  const env = makeRealEnv({
    initialRoster: `${INITIAL_ROSTER}\n## 实测记录\n\n${legacySame}\n${legacyDistinct}\n`,
    startMs: start,
  });
  try {
    env.roster.syncFromFile();
    const astraCand = env.store.candidates().find((c) => c.model.modelId === 'gpt-6.2-astra')!;

    // 1. Immutable legacy source key: editing summary via confirmFieldRecord then revoking MUST NOT resurrect legacySame,
    //    while distinct historical hand-written entry (different date & model) stays visible!
    const legacyId = 'fr_r2_legacy' as FieldRecordId;
    env.store.insertFieldRecord({
      id: legacyId, candidateId: astraCand.id, taskId: null, seatHandle: '审查官', summary: '抓真并发缺陷准',
      metrics: { reviewRounds: null, blockersRaised: null, blockersUpheld: null, wallMinutes: null, outputTokens: null },
      confirmedByUser: true, status: 'confirmed', createdAt: Date.UTC(2026, 11, 3, 12, 0, 0),
    });
    env.roster.confirmFieldRecord(legacyId, { summary: '润色后的旧记录新摘要' });
    await env.rpc.call('fieldRecord/revoke', { recordIds: [legacyId] });
    const afterRevoke = await env.rpc.call('fieldRecord/list', {});
    assert.ok(!afterRevoke.some((r) => r.id === legacyId));
    assert.ok(!afterRevoke.some((r) => r.seatHandle.includes('旧任务')));
    assert.ok(afterRevoke.some((r) => r.seatHandle.includes('另任务')));

    // 2. CJK absolute paths & 2-char CJK project name guard (while normal slash terms pass)
    const projCjk = path.join(env.tmpDir, '星河');
    fs.mkdirSync(projCjk, { recursive: true });
    const tCjk = await env.orch.createTask({
      title: '中文护栏验证', projectDir: projCjk,
      lead: { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' }, permission: 'full_access',
    });
    const leadCjkCtx = { taskId: tCjk.task.id, seatId: tCjk.task.leadSeatId, role: 'lead' as const };
    const stCjk = await env.orch.handleMcpTool(leadCjkCtx, 'propose_staffing', {
      rows: [{
        handle: '设计', charter: { responsibility: '设计', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
        model: { backend: 'antigravity', modelId: 'gemini-4-neon', effort: 'high' }, permission: 'read_only', access: 'read', checks: [], candidateId: null,
      }],
    }) as { seats: Array<{ id: SeatId }> };
    const designId = stCjk.seats[0]!.id;
    await env.orch.handleMcpTool({ taskId: tCjk.task.id, seatId: designId, role: 'member' }, 'report_done', { summary: '完成设计' });

    await assert.rejects(
      () => env.orch.handleMcpTool(leadCjkCtx, 'submit_field_records', { records: [{ seatHandle: '设计', summary: '在 /研发/样例 下复核通过' }] }),
      /本地绝对路径/,
    );
    await assert.rejects(
      () => env.orch.handleMcpTool(leadCjkCtx, 'submit_field_records', { records: [{ seatHandle: '设计', summary: '分析项目 星河 的失败条件准确' }] }),
      /项目目录名/,
    );
    // Normal CJK slash expressions & ratios must NOT be falsely rejected
    const okCjk = await env.orch.handleMcpTool(leadCjkCtx, 'submit_field_records', {
      records: [{ seatHandle: '设计', summary: '前端/后端/测试协同设计稳健，一次过1/2复杂场景' }],
    }) as { records: Array<{ id: FieldRecordId; status: string }> };
    assert.equal(okCjk.records[0]!.status, 'confirmed');
    const recCjkId = okCjk.records[0]!.id;

    // 3. Mixed manual edit (heading + valid summary) -> import MUST perform ZERO DB writes & keep conflict + file untouched;
    //    restoring heading and retrying import clears conflict and imports the summary!
    const diskClean = fs.readFileSync(env.rosterPath, 'utf8');
    const mixedEdit = diskClean
      .replace('## 模型实测记录（SwarmIDE 内核托管区块，请勿手改）', '## 人工改写的记录标题')
      .replace('前端/后端/测试协同设计稳健，一次过1/2复杂场景', '导入验证改写后的新摘要');
    fs.writeFileSync(env.rosterPath, mixedEdit, 'utf8');
    const impMixed = await env.rpc.call('talent/resolveMirrorConflict', { strategy: 'import' });
    assert.equal(impMixed.imported, 0);
    assert.equal(impMixed.mirror.state, 'conflict');
    assert.ok(impMixed.skipped.some((s) => s.includes('非摘要改动')));
    assert.equal(fs.readFileSync(env.rosterPath, 'utf8'), mixedEdit);
    // Zero DB write on conflict!
    assert.equal(env.store.fieldRecord(recCjkId)!.summary, '前端/后端/测试协同设计稳健，一次过1/2复杂场景');

    // Restore heading while keeping the edited summary -> retry import succeeds cleanly
    const fixedHeading = mixedEdit.replace('## 人工改写的记录标题', '## 模型实测记录（SwarmIDE 内核托管区块，请勿手改）');
    fs.writeFileSync(env.rosterPath, fixedHeading, 'utf8');
    const impFixed = await env.rpc.call('talent/resolveMirrorConflict', { strategy: 'import' });
    assert.equal(impFixed.imported, 1);
    assert.equal(impFixed.mirror.state, 'synced');
    assert.equal(impFixed.skipped.length, 0);
    assert.equal(env.store.fieldRecord(recCjkId)!.summary, '导入验证改写后的新摘要');

    // 4. Mid-turn model switch pinning:
    //    a) In-flight lead running model A (gpt-6.2-astra) switched mid-turn to model B (claude-opus-5-5) STILL cannot evaluate A!
    //    b) In-flight member running model A (gpt-6.2-astra) switched mid-turn to model B (gemini-4-neon): its report_done stays attributed to segment A!
    const tPin = await env.orch.createTask({
      title: '在途回合归属验证', projectDir: null,
      lead: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' }, permission: 'full_access',
    });
    const leadPinId = tPin.task.leadSeatId;
    const leadPinCtx = { taskId: tPin.task.id, seatId: leadPinId, role: 'lead' as const };
    const stPin = await env.orch.handleMcpTool(leadPinCtx, 'propose_staffing', {
      rows: [{
        handle: '分析员', charter: { responsibility: '分析', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
        model: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' }, permission: 'read_only', access: 'read', checks: [], candidateId: null,
      }],
    }) as { seats: Array<{ id: SeatId }> };
    const analystId = stPin.seats[0]!.id;
    const analystSegA = env.store.segmentsOfSeat(tPin.task.id, analystId)[0]!;

    // Start in-flight turns on BOTH lead (running gpt-6.2-astra) and analyst (running gpt-6.2-astra)
    const sentBeforeLead = env.codex.sent.length;
    await env.rpc.call('composer/send', { taskId: tPin.task.id, text: '主控开始分析', mentions: [], focusSeatId: null, clientMessageId: 'cm_pin_lead' });
    for (let i = 0; i < 100 && env.codex.sent.length <= sentBeforeLead; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(env.store.getSeat(tPin.task.id, leadPinId)!.runtime, 'running');
    const sentBeforeAnalyst = env.codex.sent.length;
    await env.orch.handleMcpTool(leadPinCtx, 'assign', { seatHandle: '分析员', brief: '分析员开工' });
    for (let i = 0; i < 100 && env.codex.sent.length <= sentBeforeAnalyst; i++) await new Promise((r) => setTimeout(r, 20));
    const analystHandle = env.codex.sent.at(-1)!.handle;
    assert.equal(env.store.getSeat(tPin.task.id, analystId)!.runtime, 'running');

    // Switch BOTH seats' configured model mid-turn via setSeatModel
    env.advance(60_000);
    await env.rpc.call('seat/setModel', { taskId: tPin.task.id, seatId: analystId, model: { backend: 'codex', modelId: 'gpt-6.3-mini', effort: 'medium' } });
    const analystSegs = env.store.segmentsOfSeat(tPin.task.id, analystId);
    assert.equal(analystSegs.length, 2);
    const analystSegB = analystSegs[1]!;

    // Analyst calls report_done DURING its still-running model-A turn -> MUST attribute to segment A, NOT segment B!
    await env.orch.handleMcpTool({ taskId: tPin.task.id, seatId: analystId, role: 'member' }, 'report_done', { summary: 'A模型本回合完成分析' });
    // Now switch lead's configured model from codex/gpt-6.2-astra to codex/gpt-6.3-mini mid-turn (liveModelSwitch keeps current turn running)
    await env.rpc.call('seat/setModel', { taskId: tPin.task.id, seatId: leadPinId, model: { backend: 'codex', modelId: 'gpt-6.3-mini', effort: 'high' } });

    // Analyst's mid-turn report_done stays pinned to segment A (even if lead shares the same model); segment B has NO substantive work
    const reportsPin = env.orch.talent.segmentReports(env.store.getTask(tPin.task.id)!);
    assert.ok(reportsPin.some((r) => r.segment.id === analystSegA.id));
    assert.ok(!reportsPin.some((r) => r.segment.id === analystSegB.id));
    const subSegA = await env.orch.handleMcpTool(leadPinCtx, 'submit_field_records', {
      records: [{ seatHandle: '分析员', segmentId: analystSegA.id, summary: '在途回合汇报归属到启动时执行段' }],
    }) as { records: Array<{ profileKey: string; segmentId: string }> };
    assert.equal(subSegA.records[0]!.segmentId, analystSegA.id);
    assert.equal(subSegA.records[0]!.profileKey, 'codex::gpt-6.2-astra');
    // Verify via userCreate on segment A vs segment B directly
    const recSegA = await env.rpc.call('fieldRecord/userCreate', { taskId: tPin.task.id, seatId: analystId, segmentId: analystSegA.id, summary: '归属段A核验' });
    const recSegB = await env.rpc.call('fieldRecord/userCreate', { taskId: tPin.task.id, seatId: analystId, segmentId: analystSegB.id, summary: '归属段B核验' });
    assert.equal(recSegA.metrics.reportsDone, 1);
    assert.equal(recSegB.metrics.reportsDone, 0);

    // 5. Unreported outputTokens=null MUST remain null (NOT 0), while explicit outputTokens=0 returns 0
    env.codex.finish(analystHandle, 'end_turn', { inputTokens: 150, cachedInputTokens: null, cacheWriteTokens: null, outputTokens: null, reasoningTokens: null });
    for (let i = 0; i < 100 && env.store.getSeat(tPin.task.id, analystId)!.runtime !== 'idle'; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(env.store.segmentOutputTokens(analystSegA.id), null);
    env.store.addSegmentOutputTokens(tPin.task.id, analystId, analystSegB.id, 0);
    assert.equal(env.store.segmentOutputTokens(analystSegB.id), 0);

    // 6. 90-day staleness boundary refreshes a clean mirror automatically on talent/profiles (while still respecting conflicts)
    //    Give gemini-4-neon a second task record so we can promote a stable claim, then advance 91 days
    const t2 = await env.orch.createTask({
      title: '第二任务促稳定', projectDir: projCjk,
      lead: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' }, permission: 'full_access',
    });
    const l2Ctx = { taskId: t2.task.id, seatId: t2.task.leadSeatId, role: 'lead' as const };
    const st2 = await env.orch.handleMcpTool(l2Ctx, 'propose_staffing', {
      rows: [{
        handle: '设计二', charter: { responsibility: '设计', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
        model: { backend: 'antigravity', modelId: 'gemini-4-neon', effort: 'high' }, permission: 'read_only', access: 'read', checks: [], candidateId: null,
      }],
    }) as { seats: Array<{ id: SeatId }> };
    await env.orch.handleMcpTool({ taskId: t2.task.id, seatId: st2.seats[0]!.id, role: 'member' }, 'report_done', { summary: '二期设计完毕' });
    const sub2 = await env.orch.handleMcpTool(l2Ctx, 'submit_field_records', {
      records: [{ seatHandle: '设计二', summary: '再次展现优秀的方案权衡能力' }],
    }) as { records: Array<{ id: FieldRecordId }> };
    const propStable = await env.orch.handleMcpTool(l2Ctx, 'propose_profile_update', {
      profileKey: 'antigravity::gemini-4-neon', rationale: '双任务复现',
      ops: [{ op: 'add', kind: 'strengths', text: '复杂方案权衡稳健', evidenceRecordIds: [recCjkId, sub2.records[0]!.id], promote: true }],
    }) as { gateSeq: BoardSeq; status: string };
    assert.equal(propStable.status, 'auto_approved');
    assert.ok(fs.readFileSync(env.rosterPath, 'utf8').includes('复杂方案权衡稳健（稳定'));

    // Advance 91 days with NO writes -> talent/profiles refreshes clean mirror to 陈旧!
    env.advance(PROFILE_LIMITS.STALE_AFTER_MS + 24 * 60 * 60 * 1000);
    const after91d = await env.rpc.call('talent/profiles', {});
    assert.equal(after91d.mirror.state, 'synced');
    assert.ok(fs.readFileSync(env.rosterPath, 'utf8').includes('复杂方案权衡稳健（陈旧'));
  } finally {
    await env.cleanup();
  }
});

test('R3 regressions: 3-way import (no DB clobber, zero write on swapped IDs/divergence), 1-to-1 legacy model match, single-segment root path + short ASCII project guard, mid-turn appendFinal snapshot & live span activeWorkMinutes', async () => {
  const legacyModelA = '- 2026-12-03 | 任务甲 | 审查 | model-a（high） | 一次通过';
  const legacyModelAMini = '- 2026-12-03 | 任务乙 | 审查 | model-a-mini（high） | 一次通过';
  const env = makeRealEnv({
    initialRoster: `${INITIAL_ROSTER}\n## 实测记录\n\n${legacyModelA}\n${legacyModelAMini}\n`,
  });
  try {
    env.roster.syncFromFile();

    // 1. Exact 1-to-1 legacy model matching: `model-a` in DB must NOT swallow `model-a-mini` on same date/seat/summary!
    const candA = {
      id: 'cand_model_a' as FieldRecord['candidateId'], name: 'Model A',
      model: { backend: 'codex' as BackendKind, modelId: 'model-a', effort: 'high' as const },
      strengths: '', weaknesses: '', available: true, rosterAnchor: null,
    };
    env.store.upsertCandidate(candA);
    const dbModelAId = 'fr_r3_model_a' as FieldRecordId;
    env.store.insertFieldRecord({
      id: dbModelAId, candidateId: candA.id, taskId: null, seatHandle: '审查', summary: '一次通过',
      metrics: { reviewRounds: null, blockersRaised: null, blockersUpheld: null, wallMinutes: null, outputTokens: null },
      confirmedByUser: true, status: 'confirmed', createdAt: Date.UTC(2026, 11, 3, 12, 0, 0),
    });
    const listBefore = await env.rpc.call('fieldRecord/list', {});
    const oncePassBefore = listBefore.filter((r) => r.summary === '一次通过');
    assert.equal(oncePassBefore.length, 2);
    assert.ok(oncePassBefore.some((r) => r.id === dbModelAId));
    assert.ok(oncePassBefore.some((r) => r.seatHandle.includes('任务乙')));
    // Revoking DB model-a hides ONLY model-a; hand-written model-a-mini stays visible!
    await env.rpc.call('fieldRecord/revoke', { recordIds: [dbModelAId] });
    const listAfter = await env.rpc.call('fieldRecord/list', {});
    const oncePassAfter = listAfter.filter((r) => r.summary === '一次通过');
    assert.equal(oncePassAfter.length, 1);
    assert.ok(oncePassAfter[0]!.seatHandle.includes('任务乙'));

    // 2. Single-segment root paths + short ASCII project names (without false positives on common lowercase tech terms / slash expressions)
    const projQx = path.join(env.tmpDir, 'QX');
    const projDb = path.join(env.tmpDir, 'db');
    fs.mkdirSync(projQx, { recursive: true });
    fs.mkdirSync(projDb, { recursive: true });
    const tQx = await env.orch.createTask({
      title: '短名与单层根路径验证', projectDir: projQx,
      lead: { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' }, permission: 'full_access',
    });
    const lQxCtx = { taskId: tQx.task.id, seatId: tQx.task.leadSeatId, role: 'lead' as const };
    const stQx = await env.orch.handleMcpTool(lQxCtx, 'propose_staffing', {
      rows: [
        {
          handle: '开发甲', charter: { responsibility: '实现', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
          model: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' }, permission: 'read_only', access: 'read', checks: [], candidateId: null,
        },
        {
          handle: '开发乙', charter: { responsibility: '设计', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
          model: { backend: 'antigravity', modelId: 'gemini-4-neon', effort: 'high' }, permission: 'read_only', access: 'read', checks: [], candidateId: null,
        },
      ],
    }) as { seats: Array<{ id: SeatId; handle: string }> };
    const sA = stQx.seats.find((s) => s.handle === '开发甲')!.id;
    const sB = stQx.seats.find((s) => s.handle === '开发乙')!.id;
    await env.orch.handleMcpTool({ taskId: tQx.task.id, seatId: sA, role: 'member' }, 'report_done', { summary: '甲完成' });
    await env.orch.handleMcpTool({ taskId: tQx.task.id, seatId: sB, role: 'member' }, 'report_done', { summary: '乙完成' });

    for (const bad of ['查看 /LICENSE 后核对要求', '读取 /.env 失败', '复核项目 QX 的边界', '定位 QX 并发缺陷']) {
      await assert.rejects(
        () => env.orch.handleMcpTool(lQxCtx, 'submit_field_records', { records: [{ seatHandle: '开发甲', summary: bad }] }),
        /本地绝对路径|项目目录名/,
        `expected rejection for: ${bad}`,
      );
    }
    // Common lowercase 2-letter tech term `db` without project context passes, while explicit project context rejects
    const tDb = await env.orch.createTask({
      title: '小写缩写不误杀', projectDir: projDb,
      lead: { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' }, permission: 'full_access',
    });
    const lDbCtx = { taskId: tDb.task.id, seatId: tDb.task.leadSeatId, role: 'lead' as const };
    const stDb = await env.orch.handleMcpTool(lDbCtx, 'propose_staffing', {
      rows: [{
        handle: '数据库', charter: { responsibility: '排障', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
        model: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'medium' }, permission: 'read_only', access: 'read', checks: [], candidateId: null,
      }],
    }) as { seats: Array<{ id: SeatId }> };
    await env.orch.handleMcpTool({ taskId: tDb.task.id, seatId: stDb.seats[0]!.id, role: 'member' }, 'report_done', { summary: '完成排查' });
    await assert.rejects(
      () => env.orch.handleMcpTool(lDbCtx, 'submit_field_records', { records: [{ seatHandle: '数据库', summary: '排查项目 db 的连接泄漏' }] }),
      /项目目录名/,
    );
    const okDb = await env.orch.handleMcpTool(lDbCtx, 'submit_field_records', {
      records: [{ seatHandle: '数据库', summary: '优化 db 锁逻辑稳健，支持 GET / POST 与读/写并发' }],
    }) as { records: Array<{ status: string }> };
    assert.equal(okDb.records[0]!.status, 'confirmed');

    // 3. 3-way mirror import:
    //    a) Sync recA & recB; edit ONLY recA on disk, edit recB in SQLite (triggering conflict) -> import MUST keep DB's newer recB!
    const subAB = await env.orch.handleMcpTool(lQxCtx, 'submit_field_records', {
      records: [
        { seatHandle: '开发甲', summary: '甲初版摘要' },
        { seatHandle: '开发乙', summary: '乙初版摘要' },
      ],
    }) as { records: Array<{ id: FieldRecordId; seatHandle: string }> };
    const recAId = subAB.records.find((r) => r.seatHandle === '开发甲')!.id;
    const recBId = subAB.records.find((r) => r.seatHandle === '开发乙')!.id;

    const cleanDisk = fs.readFileSync(env.rosterPath, 'utf8');
    // Edit ONLY recA in roster.md
    const diskEditA = cleanDisk.replace('甲初版摘要', '甲在文件里润色');
    fs.writeFileSync(env.rosterPath, diskEditA, 'utf8');
    // Edit recB in SQLite via confirmFieldRecord -> triggers conflict, disk stays untouched
    await env.rpc.call('fieldRecord/confirm', { id: recBId, edits: { summary: '乙在应用内润色' } });
    assert.equal(env.roster.mirrorStatus().state, 'conflict');

    const threeWay = await env.rpc.call('talent/resolveMirrorConflict', { strategy: 'import' });
    assert.equal(threeWay.imported, 1);
    assert.equal(threeWay.skipped.length, 0);
    assert.equal(threeWay.mirror.state, 'synced');
    assert.equal(env.store.fieldRecord(recAId)!.summary, '甲在文件里润色');
    assert.equal(env.store.fieldRecord(recBId)!.summary, '乙在应用内润色'); // MUST NOT be clobbered by old disk!

    //    b) Swap fr:ID tags between recA and recB -> import returns conflict with ZERO DB writes!
    const after3WayDisk = fs.readFileSync(env.rosterPath, 'utf8');
    const swapped = after3WayDisk
      .replace(`<!-- fr:${recAId} -->`, '<!-- fr:__TMP__ -->')
      .replace(`<!-- fr:${recBId} -->`, `<!-- fr:${recAId} -->`)
      .replace('<!-- fr:__TMP__ -->', `<!-- fr:${recBId} -->`);
    fs.writeFileSync(env.rosterPath, swapped, 'utf8');
    const impSwap = await env.rpc.call('talent/resolveMirrorConflict', { strategy: 'import' });
    assert.equal(impSwap.imported, 0);
    assert.equal(impSwap.mirror.state, 'conflict');
    assert.equal(env.store.fieldRecord(recAId)!.summary, '甲在文件里润色');
    assert.equal(env.store.fieldRecord(recBId)!.summary, '乙在应用内润色');

    //    c) Two-sided divergent edit on the SAME record recA (disk says X, DB says Y) -> conflict with ZERO DB writes!
    fs.writeFileSync(env.rosterPath, after3WayDisk.replace('甲在文件里润色', '甲磁盘分歧版本'), 'utf8');
    await env.rpc.call('fieldRecord/confirm', { id: recAId, edits: { summary: '甲应用分歧版本' } });
    const impDiv = await env.rpc.call('talent/resolveMirrorConflict', { strategy: 'import' });
    assert.equal(impDiv.imported, 0);
    assert.equal(impDiv.mirror.state, 'conflict');
    assert.ok(impDiv.skipped.some((s) => s.includes('双向分歧')));
    assert.equal(env.store.fieldRecord(recAId)!.summary, '甲应用分歧版本');

    // 4. Mid-turn live switch:
    //    a) A runs 1 min -> live-switch to B (closes segA) -> 1 min later A calls report_done BEFORE turn_end:
    //       segA.activeWorkMinutes === 2 (NOT null) and segB.activeWorkMinutes === null!
    //    b) When A's turn ends, appendFinal's agent_message has fromSnapshot.modelId === A and segmentId === segA.id!
    const tMid = await env.orch.createTask({
      title: '在途切模快照与活跃工时', projectDir: null,
      lead: { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' }, permission: 'full_access',
    });
    const lMidCtx = { taskId: tMid.task.id, seatId: tMid.task.leadSeatId, role: 'lead' as const };
    const stMid = await env.orch.handleMcpTool(lMidCtx, 'propose_staffing', {
      rows: [{
        handle: '研判', charter: { responsibility: '调研', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
        model: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' }, permission: 'read_only', access: 'read', checks: [], candidateId: null,
      }],
    }) as { seats: Array<{ id: SeatId }> };
    const mId = stMid.seats[0]!.id;
    const segA = env.store.segmentsOfSeat(tMid.task.id, mId)[0]!;

    const sentBefore = env.codex.sent.length;
    await env.orch.handleMcpTool(lMidCtx, 'assign', { seatHandle: '研判', brief: '研判任务' });
    for (let i = 0; i < 100 && env.codex.sent.length <= sentBefore; i++) await new Promise((r) => setTimeout(r, 20));
    const mHandle = env.codex.sent.at(-1)!.handle;

    // 1 min into A's turn -> switch configured model to B (closes segA.endedAt, opens segB)
    env.advance(60_000);
    await env.rpc.call('seat/setModel', { taskId: tMid.task.id, seatId: mId, model: { backend: 'codex', modelId: 'gpt-6.3-mini', effort: 'medium' } });
    const segB = env.store.segmentsOfSeat(tMid.task.id, mId)[1]!;

    // 1 min later (total 2 min elapsed on A's live turn), A emits report_done while still running!
    env.advance(60_000);
    await env.orch.handleMcpTool({ taskId: tMid.task.id, seatId: mId, role: 'member' }, 'report_done', { summary: 'A完成研判' });

    // Snapshot L1 BEFORE turn_end: segA MUST already show activeWorkMinutes === 2; segB MUST show null!
    const subA = await env.orch.handleMcpTool(lMidCtx, 'submit_field_records', {
      records: [{ seatHandle: '研判', segmentId: segA.id, summary: 'A模型研判准确' }],
    }) as { records: Array<{ id: FieldRecordId }> };
    assert.equal(env.store.fieldRecord(subA.records[0]!.id)!.metrics.activeWorkMinutes, 2);
    const userB = await env.rpc.call('fieldRecord/userCreate', { taskId: tMid.task.id, seatId: mId, segmentId: segB.id, summary: 'B尚未执行' });
    assert.equal(userB.metrics.activeWorkMinutes, null);

    // Now finish A's turn with text -> appendFinal MUST stamp modelId='gpt-6.2-astra' and segmentId=segA.id (NOT B)!
    env.codex.text(mHandle, '研判总结已完成');
    env.codex.finish(mHandle, 'end_turn');
    for (let i = 0; i < 100 && env.store.getSeat(tMid.task.id, mId)!.runtime !== 'idle'; i++) await new Promise((r) => setTimeout(r, 20));
    const finalMsg = env.store.seatEventsOfKind(tMid.task.id, mId, 'agent_message')
      .map((e) => env.store.getEvent(tMid.task.id, e.seq as BoardSeq)!)
      .find((e) => e.body.includes('研判总结已完成'));
    assert.ok(finalMsg, 'expected appendFinal agent_message');
    assert.equal(finalMsg.fromSnapshot?.modelId, 'gpt-6.2-astra');
    assert.equal(finalMsg.fromSnapshot?.effort, 'high');
    assert.equal(finalMsg.fromSnapshot?.segmentId, segA.id);
  } finally {
    await env.cleanup();
  }
});

test('R4 regressions: task/rename before or after revoke preserves immutable legacy source, crashed orphan span never inflates activeWorkMinutes across restart, post-order CJK project context & single-segment CJK root path guard', async () => {
  const legacyTaskOld = '- 2026-12-03 | 原任务名 | 审查 | model-a（high） | 一次通过';
  const legacyTaskOld2 = '- 2026-12-03 | 原任务名二 | 审查 | model-a（high） | 一次通过二';
  const legacyMini = '- 2026-12-03 | 原任务名 | 审查 | model-a-mini（high） | 一次通过';
  const env = makeRealEnv({
    initialRoster: `${INITIAL_ROSTER}\n## 实测记录\n\n${legacyTaskOld}\n${legacyTaskOld2}\n${legacyMini}\n`,
  });
  try {
    env.roster.syncFromFile();
    const candA = {
      id: 'cand_r4_a' as FieldRecord['candidateId'], name: 'Model A',
      model: { backend: 'codex' as BackendKind, modelId: 'model-a', effort: 'high' as const },
      strengths: '', weaknesses: '', available: true, rosterAnchor: null,
    };
    env.store.upsertCandidate(candA);

    // 1a. Revoke first, then task/rename -> old record MUST stay hidden (not resurrect as fr_roster_*), while model-a-mini stays visible
    const t1 = await env.orch.createTask({
      title: '原任务名', projectDir: null,
      lead: { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' }, permission: 'full_access',
    });
    const rec1Id = 'fr_r4_legacy_1' as FieldRecordId;
    // Simulate legacy unpinned row (legacy_source_key=NULL) migrated on DB reopen
    env.store.kernelDb.run(
      'INSERT INTO field_records(id,candidate_id,task_id,seat_handle,summary,metrics_json,confirmed_by_user,created_at,status,legacy_source_key) VALUES (?,?,?,?,?,?,?,?,?,NULL)',
      rec1Id, candA.id, t1.task.id, '审查', '一次通过', '{}', 1, Date.UTC(2026, 11, 3, 12, 0, 0), 'confirmed',
    );
    // Reopen Store to trigger migration backfill of legacy_source_key
    const migratedStore = new Store(env.dbPath);
    migratedStore.close();

    await env.rpc.call('fieldRecord/revoke', { recordIds: [rec1Id] });
    await env.rpc.call('task/rename', { taskId: t1.task.id, title: '改名后的新任务标题' });
    const listAfter1 = await env.rpc.call('fieldRecord/list', {});
    assert.equal(listAfter1.filter((r) => r.summary === '一次通过').length, 1);
    assert.ok(listAfter1.find((r) => r.summary === '一次通过')!.candidateId.includes('model-a-mini'));

    // 1b. Reverse order: task/rename FIRST, then revoke -> also MUST stay hidden!
    const t2 = await env.orch.createTask({
      title: '原任务名二', projectDir: null,
      lead: { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' }, permission: 'full_access',
    });
    const rec2Id = 'fr_r4_legacy_2' as FieldRecordId;
    env.store.kernelDb.run(
      'INSERT INTO field_records(id,candidate_id,task_id,seat_handle,summary,metrics_json,confirmed_by_user,created_at,status,legacy_source_key) VALUES (?,?,?,?,?,?,?,?,?,NULL)',
      rec2Id, candA.id, t2.task.id, '审查', '一次通过二', '{}', 1, Date.UTC(2026, 11, 3, 12, 0, 0), 'confirmed',
    );
    await env.rpc.call('task/rename', { taskId: t2.task.id, title: '先改名再撤销的新标题' });
    await env.rpc.call('fieldRecord/revoke', { recordIds: [rec2Id] });
    const listAfter2 = await env.rpc.call('fieldRecord/list', {});
    assert.equal(listAfter2.filter((r) => r.summary === '一次通过二').length, 0);

    // 2. Post-order CJK project context (`排查 db 项目中的问题`) & single-segment CJK root path (`在 /研发 下核对`)
    const projDb = path.join(env.tmpDir, 'db');
    fs.mkdirSync(projDb, { recursive: true });
    const tGuard = await env.orch.createTask({
      title: '中文词序与单段中文根路径', projectDir: projDb,
      lead: { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' }, permission: 'full_access',
    });
    const lGuardCtx = { taskId: tGuard.task.id, seatId: tGuard.task.leadSeatId, role: 'lead' as const };
    const stGuard = await env.orch.handleMcpTool(lGuardCtx, 'propose_staffing', {
      rows: [{
        handle: '排障', charter: { responsibility: '排障', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
        model: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' }, permission: 'read_only', access: 'read', checks: [], candidateId: null,
      }],
    }) as { seats: Array<{ id: SeatId }> };
    await env.orch.handleMcpTool({ taskId: tGuard.task.id, seatId: stGuard.seats[0]!.id, role: 'member' }, 'report_done', { summary: '排障结束' });
    for (const bad of ['排查 db 项目中的问题', '在 db 仓库里复现', '在 /研发 下核对', '查看（/研发）配置']) {
      await assert.rejects(
        () => env.orch.handleMcpTool(lGuardCtx, 'submit_field_records', { records: [{ seatHandle: '排障', summary: bad }] }),
        /本地绝对路径|项目目录名/,
        `expected rejection for: ${bad}`,
      );
    }
    const okGuard = await env.orch.handleMcpTool(lGuardCtx, 'submit_field_records', {
      records: [{ seatHandle: '排障', summary: '优化 db 锁逻辑清晰，前/后端联调一次过 1/2' }],
    }) as { records: Array<{ status: string }> };
    assert.equal(okGuard.records[0]!.status, 'confirmed');

    // 3. Crashed orphan open span across process restart: B leaves ended_at=NULL -> restart with fresh Orchestrator/TurnStream ->
    //    advance 1 day -> switch to C and run 1 min -> B.activeWorkMinutes MUST stay null (NOT 1441), while live C === 1!
    const tCrash = await env.orch.createTask({
      title: '崩溃孤儿span验证', projectDir: null,
      lead: { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' }, permission: 'full_access',
    });
    const lCrashCtx = { taskId: tCrash.task.id, seatId: tCrash.task.leadSeatId, role: 'lead' as const };
    const stCrash = await env.orch.handleMcpTool(lCrashCtx, 'propose_staffing', {
      rows: [{
        handle: '模型岗', charter: { responsibility: '分析', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
        model: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' }, permission: 'read_only', access: 'read', checks: [], candidateId: null,
      }],
    }) as { seats: Array<{ id: SeatId }> };
    const crashSeatId = stCrash.seats[0]!.id;
    const segB = env.store.segmentsOfSeat(tCrash.task.id, crashSeatId)[0]!;
    // Simulate a crashed turn on segment B that left an orphan open span (ended_at=NULL) in SQLite
    env.store.openTurnSpan('span_orphan_crash_b', tCrash.task.id, crashSeatId, segB.id, env.now());

    // Simulate process restart 1 day later with a fresh Orchestrator + TurnStream over the SAME SQLite store
    env.advance(24 * 60 * 60 * 1000);
    const restartedCodex = new FlowAdapter('codex', 'native');
    const restartedOrch = new Orchestrator(
      env.store,
      { 'claude-code': new FlowAdapter('claude-code', 'native'), codex: restartedCodex, antigravity: new FlowAdapter('antigravity', 'native') },
      env.orch.worktrees, env.roster, null,
      { dataDir: path.join(env.tmpDir, 'data'), experienceMirrorEnabled: false, now: env.now },
    );
    const restartedRpc = new RpcDispatcher(restartedOrch);
    try {
      await restartedRpc.call('seat/setModel', { taskId: tCrash.task.id, seatId: crashSeatId, model: { backend: 'codex', modelId: 'gpt-6.3-mini', effort: 'medium' } });
      const segC = env.store.segmentsOfSeat(tCrash.task.id, crashSeatId)[1]!;
      const sentBeforeC = restartedCodex.sent.length;
      await restartedOrch.handleMcpTool(lCrashCtx, 'assign', { seatHandle: '模型岗', brief: '重启后由C执行' });
      for (let i = 0; i < 100 && restartedCodex.sent.length <= sentBeforeC; i++) await new Promise((r) => setTimeout(r, 20));
      env.advance(60_000);

      // Query segment B while C is running: B's orphan span from yesterday MUST NOT produce 1441 minutes!
      const recB = await restartedRpc.call('fieldRecord/userCreate', { taskId: tCrash.task.id, seatId: crashSeatId, segmentId: segB.id, summary: '重启前B段核验' });
      assert.equal(recB.metrics.activeWorkMinutes, null);
      // Meanwhile live segment C accurately reports its 1 minute of active execution!
      const recC = await restartedRpc.call('fieldRecord/userCreate', { taskId: tCrash.task.id, seatId: crashSeatId, segmentId: segC.id, summary: '重启后C段运行中核验' });
      assert.equal(recC.metrics.activeWorkMinutes, 1);
    } finally {
      await restartedOrch.shutdown();
    }
  } finally {
    await env.cleanup();
  }
});

test('fieldRecord/decideBatch expectedDrafts optimistic concurrency enforces exact set and summary with zero DB writes on conflict', async () => {
  const env = makeRealEnv();
  try {
    const created = await env.orch.createTask({
      title: '批量确认乐观并发验证', projectDir: null,
      lead: { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' }, permission: 'ask',
    });
    const taskId = created.task.id;
    const leadCtx = { taskId, seatId: created.task.leadSeatId, role: 'lead' as const };
    const prop = await env.orch.handleMcpTool(leadCtx, 'propose_staffing', {
      rows: [
        {
          handle: '研发甲', charter: { responsibility: '实现', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
          model: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' }, permission: 'read_only', access: 'read', checks: [], candidateId: null,
        },
        {
          handle: '研发乙', charter: { responsibility: '设计', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
          model: { backend: 'antigravity', modelId: 'gemini-4-neon', effort: 'high' }, permission: 'read_only', access: 'read', checks: [], candidateId: null,
        },
      ],
    }) as { proposalSeq: BoardSeq };
    await env.rpc.call('staffing/decide', { taskId, proposalSeq: prop.proposalSeq, decision: 'approve' });
    const seatA = env.store.seatByHandle(taskId, '研发甲')!;
    const seatB = env.store.seatByHandle(taskId, '研发乙')!;
    await env.orch.handleMcpTool({ taskId, seatId: seatA.id, role: 'member' }, 'report_done', { summary: '甲完成' });
    await env.orch.handleMcpTool({ taskId, seatId: seatB.id, role: 'member' }, 'report_done', { summary: '乙完成' });

    // 1. Submit initial draft (rec1) -> creates pending gate
    const sub1 = await env.orch.handleMcpTool(leadCtx, 'submit_field_records', {
      records: [{ seatHandle: '研发甲', summary: '甲初版实测结论' }],
    }) as { seq: BoardSeq; records: Array<{ id: FieldRecordId }> };
    const gateSeq = sub1.seq;
    const rec1Id = sub1.records[0]!.id;

    // 2. Lead merges a second draft (rec2) into the SAME pending gate before user clicks confirm
    const sub2 = await env.orch.handleMcpTool(leadCtx, 'submit_field_records', {
      records: [{ seatHandle: '研发乙', summary: '乙初版实测结论' }],
    }) as { seq: BoardSeq; records: Array<{ id: FieldRecordId }> };
    assert.equal(sub2.seq, gateSeq);
    const rec2Id = sub2.records[0]!.id;

    // Case A (added draft): stale expectedDrafts containing only rec1 MUST fail with conflict & zero DB writes
    await assert.rejects(
      () => env.rpc.call('fieldRecord/decideBatch', {
        taskId, gateSeq, decision: 'confirm_all',
        expectedDrafts: [{ recordId: rec1Id, summary: '甲初版实测结论' }],
      }),
      (err: unknown) => err instanceof Error && 'code' in err && (err as { code: string }).code === 'conflict',
    );
    assert.equal(env.store.fieldRecord(rec1Id)!.status, 'draft');
    assert.equal(env.store.fieldRecord(rec2Id)!.status, 'draft');
    assert.equal((env.store.getEvent(taskId, gateSeq)!.payload as FieldRecordBatchGatePayload).status, 'pending');

    // Case B (modified summary): lead updates rec2 summary in place -> stale summary in expectedDrafts MUST fail with conflict & zero DB writes
    await env.orch.handleMcpTool(leadCtx, 'submit_field_records', {
      records: [{ seatHandle: '研发乙', summary: '乙修订后的实测结论' }],
    });
    await assert.rejects(
      () => env.rpc.call('fieldRecord/decideBatch', {
        taskId, gateSeq, decision: 'confirm_all',
        expectedDrafts: [
          { recordId: rec1Id, summary: '甲初版实测结论' },
          { recordId: rec2Id, summary: '乙初版实测结论' },
        ],
      }),
      (err: unknown) => err instanceof Error && 'code' in err && (err as { code: string }).code === 'conflict',
    );
    assert.equal(env.store.fieldRecord(rec1Id)!.status, 'draft');
    assert.equal(env.store.fieldRecord(rec2Id)!.status, 'draft');
    assert.equal((env.store.getEvent(taskId, gateSeq)!.payload as FieldRecordBatchGatePayload).status, 'pending');

    // Case C (shrunk draft set): revoking rec2 leaves only rec1 as draft -> passing both in expectedDrafts MUST fail with conflict & zero DB writes
    await env.rpc.call('fieldRecord/revoke', { recordIds: [rec2Id] });
    assert.equal((env.store.getEvent(taskId, gateSeq)!.payload as FieldRecordBatchGatePayload).status, 'pending');
    await assert.rejects(
      () => env.rpc.call('fieldRecord/decideBatch', {
        taskId, gateSeq, decision: 'confirm_all',
        expectedDrafts: [
          { recordId: rec1Id, summary: '甲初版实测结论' },
          { recordId: rec2Id, summary: '乙修订后的实测结论' },
        ],
      }),
      (err: unknown) => err instanceof Error && 'code' in err && (err as { code: string }).code === 'conflict',
    );
    assert.equal(env.store.fieldRecord(rec1Id)!.status, 'draft');
    assert.equal((env.store.getEvent(taskId, gateSeq)!.payload as FieldRecordBatchGatePayload).status, 'pending');

    // Case D (exact match): matching expectedDrafts succeeds and resolves the gate
    const decided = await env.rpc.call('fieldRecord/decideBatch', {
      taskId, gateSeq, decision: 'confirm_all',
      items: [{ recordId: rec1Id, action: 'confirm', summary: '甲最终确认摘要' }],
      expectedDrafts: [{ recordId: rec1Id, summary: '甲初版实测结论' }],
    });
    assert.equal(decided.confirmed.length, 1);
    assert.equal(decided.confirmed[0]!.id, rec1Id);
    assert.equal(decided.confirmed[0]!.summary, '甲最终确认摘要');
    assert.equal(env.store.fieldRecord(rec1Id)!.status, 'confirmed');
    assert.equal((env.store.getEvent(taskId, gateSeq)!.payload as FieldRecordBatchGatePayload).status, 'resolved');
  } finally {
    await env.cleanup();
  }
});

test('TaskSnapshot.pendingTalentGates returns unresolved talent gates beyond 200-event page window independently of pendingDecisionGates', async () => {
  const env = makeRealEnv();
  try {
    const created = await env.orch.createTask({
      title: '长看板未决简历门验证', projectDir: null,
      lead: { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' }, permission: 'ask',
    });
    const taskId = created.task.id;
    const leadCtx = { taskId, seatId: created.task.leadSeatId, role: 'lead' as const };
    const prop = await env.orch.handleMcpTool(leadCtx, 'propose_staffing', {
      rows: [
        {
          handle: '实现岗', charter: { responsibility: '实现', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
          model: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' }, permission: 'read_only', access: 'read', checks: [], candidateId: null,
        },
        {
          handle: '架构岗', charter: { responsibility: '设计', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
          model: { backend: 'antigravity', modelId: 'gemini-4-neon', effort: 'high' }, permission: 'read_only', access: 'read', checks: [], candidateId: null,
        },
      ],
    }) as { proposalSeq: BoardSeq };
    await env.rpc.call('staffing/decide', { taskId, proposalSeq: prop.proposalSeq, decision: 'approve' });
    const implSeat = env.store.seatByHandle(taskId, '实现岗')!;
    const archSeat = env.store.seatByHandle(taskId, '架构岗')!;
    await env.orch.handleMcpTool({ taskId, seatId: implSeat.id, role: 'member' }, 'report_done', { summary: '实现完成' });
    await env.orch.handleMcpTool({ taskId, seatId: archSeat.id, role: 'member' }, 'report_done', { summary: '架构完成' });

    // 1. Create a pending field_record_batch gate
    const batch = await env.orch.handleMcpTool(leadCtx, 'submit_field_records', {
      records: [{ seatHandle: '实现岗', summary: '实现边界覆盖完整' }],
    }) as { seq: BoardSeq; records: Array<{ id: FieldRecordId }> };
    const batchSeq = batch.seq;
    const batchRecId = batch.records[0]!.id;

    // 2. Create a confirmed evidence record via userCreate and open a pending profile_update_proposal gate
    const evRec = await env.rpc.call('fieldRecord/userCreate', {
      taskId, seatId: archSeat.id, summary: '架构拆解清晰，模块边界合理',
    });
    const proposal = await env.orch.handleMcpTool(leadCtx, 'propose_profile_update', {
      profileKey: 'antigravity::gemini-4-neon',
      rationale: '补充架构设计观察结论',
      ops: [{ op: 'add', kind: 'strengths', text: '复杂模块边界拆解清晰', evidenceRecordIds: [evRec.id] }],
    }) as { gateSeq: BoardSeq };
    const propSeq = proposal.gateSeq;
    assert.ok(batchSeq < propSeq);

    // 3. Push > 200 subsequent board events so BOTH gates fall strictly outside the latest 200-event board/page window
    for (let i = 0; i < 210; i++) {
      env.store.appendEvent({
        taskId, kind: 'system', from: { kind: 'kernel' }, body: `后续看板消息 #${i + 1}`, createdAt: env.now() + i,
      });
    }
    const page = await env.rpc.call('board/page', { taskId, limit: 200 });
    assert.equal(page.length, 200);
    assert.ok(!page.some((e) => e.seq === batchSeq || e.seq === propSeq));

    // 4. task/get MUST surface both gates in pendingTalentGates (asc by seq), while leaving pendingDecisionGates untouched!
    const snap = await env.rpc.call('task/get', { taskId });
    assert.deepEqual((snap.pendingTalentGates ?? []).map((e) => e.seq), [batchSeq, propSeq]);
    assert.equal((snap.pendingDecisionGates ?? []).length, 0);
    const listItem = (await env.rpc.call('task/list', {})).find((t) => t.id === taskId)!;
    assert.equal(listItem.pendingDecisionGates, 0);

    // 5. Resolve batch gate -> pendingTalentGates drops batchSeq and keeps propSeq
    await env.rpc.call('fieldRecord/decideBatch', {
      taskId, gateSeq: batchSeq, decision: 'confirm_all',
      expectedDrafts: [{ recordId: batchRecId, summary: '实现边界覆盖完整' }],
    });
    const snapAfterBatch = await env.rpc.call('task/get', { taskId });
    assert.deepEqual((snapAfterBatch.pendingTalentGates ?? []).map((e) => e.seq), [propSeq]);

    // 6. Decide proposal gate -> pendingTalentGates becomes empty
    await env.rpc.call('talent/decideProfileProposal', { taskId, gateSeq: propSeq, decision: 'reject' });
    const snapAfterProp = await env.rpc.call('task/get', { taskId });
    assert.deepEqual(snapAfterProp.pendingTalentGates ?? [], []);
  } finally {
    await env.cleanup();
  }
});

test('R1 patch regressions: duplicate same-segment batch submission normalizes gate & expectedDrafts, and fieldRecord/confirm rolls back atomically if gate update fails', async () => {
  const env = makeRealEnv();
  try {
    const created = await env.orch.createTask({
      title: '重复记录归一化与单条确认事务回滚', projectDir: null,
      lead: { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' }, permission: 'ask',
    });
    const taskId = created.task.id;
    const leadCtx = { taskId, seatId: created.task.leadSeatId, role: 'lead' as const };
    const prop = await env.orch.handleMcpTool(leadCtx, 'propose_staffing', {
      rows: [
        {
          handle: '开发甲', charter: { responsibility: '实现', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
          model: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' }, permission: 'read_only', access: 'read', checks: [], candidateId: null,
        },
        {
          handle: '开发乙', charter: { responsibility: '实现', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
          model: { backend: 'antigravity', modelId: 'gemini-4-neon', effort: 'high' }, permission: 'read_only', access: 'read', checks: [], candidateId: null,
        },
      ],
    }) as { proposalSeq: BoardSeq };
    await env.rpc.call('staffing/decide', { taskId, proposalSeq: prop.proposalSeq, decision: 'approve' });
    const seatA = env.store.seatByHandle(taskId, '开发甲')!;
    const seatB = env.store.seatByHandle(taskId, '开发乙')!;
    await env.orch.handleMcpTool({ taskId, seatId: seatA.id, role: 'member' }, 'report_done', { summary: '甲完成' });
    await env.orch.handleMcpTool({ taskId, seatId: seatB.id, role: 'member' }, 'report_done', { summary: '乙完成' });

    // 1. Submit TWO summaries for the SAME member & segment in a single submit_field_records call
    const dupSub = await env.orch.handleMcpTool(leadCtx, 'submit_field_records', {
      records: [
        { seatHandle: '开发甲', summary: '第一版临时评价' },
        { seatHandle: '开发甲', summary: '第二版最终评价' },
      ],
    }) as { seq: BoardSeq; records: Array<{ id: FieldRecordId }> };
    const gateSeq1 = dupSub.seq;
    const recAId = dupSub.records[0]!.id;
    assert.equal(dupSub.records[1]!.id, recAId);

    // Read gate card from task/get -> MUST be normalized to 1 unique recordId with final summary
    const snap1 = await env.rpc.call('task/get', { taskId });
    assert.equal(snap1.pendingTalentGates?.length, 1);
    const gatePayload1 = snap1.pendingTalentGates![0]!.payload as FieldRecordBatchGatePayload;
    assert.equal(gatePayload1.records.length, 1);
    assert.equal(gatePayload1.records[0]!.id, recAId);
    assert.equal(gatePayload1.records[0]!.summary, '第二版最终评价');

    // Conflicting duplicate summaries in expectedDrafts MUST still be rejected with bad_request (zero writes)
    await assert.rejects(
      () => env.rpc.call('fieldRecord/decideBatch', {
        taskId, gateSeq: gateSeq1, decision: 'confirm_all',
        expectedDrafts: [
          { recordId: recAId, summary: '第二版最终评价' },
          { recordId: recAId, summary: '互相矛盾的摘要' },
        ],
      }),
      (err: unknown) => err instanceof Error && 'code' in err && (err as { code: string }).code === 'bad_request',
    );
    assert.equal(env.store.fieldRecord(recAId)!.status, 'draft');

    // Legacy pre-existing card with identical duplicate (recordId, summary) entries MUST succeed cleanly
    const decided1 = await env.rpc.call('fieldRecord/decideBatch', {
      taskId, gateSeq: gateSeq1, decision: 'confirm_all',
      expectedDrafts: [
        { recordId: recAId, summary: '第二版最终评价' },
        { recordId: recAId, summary: '第二版最终评价' },
      ],
    });
    assert.equal(decided1.confirmed.length, 1);
    assert.equal(env.store.fieldRecord(recAId)!.status, 'confirmed');
    assert.equal((env.store.getEvent(taskId, gateSeq1)!.payload as FieldRecordBatchGatePayload).status, 'resolved');

    // 2. Single-record confirmFieldRecord atomicity: if board_events UPDATE fails, field_records & roster.md MUST stay untouched!
    const subB = await env.orch.handleMcpTool(leadCtx, 'submit_field_records', {
      records: [{ seatHandle: '开发乙', summary: '乙原子回滚核验摘要' }],
    }) as { seq: BoardSeq; records: Array<{ id: FieldRecordId }> };
    const gateSeq2 = subB.seq;
    const recBId = subB.records[0]!.id;
    const rosterBeforeFail = fs.readFileSync(env.rosterPath, 'utf8');
    assert.ok(!rosterBeforeFail.includes('乙原子回滚核验摘要'));

    // Inject a temporary SQLite trigger that aborts ONLY board_events.payload_json updates
    env.store.kernelDb.run(`
      CREATE TEMP TRIGGER fail_board_event_payload_update
      BEFORE UPDATE OF payload_json ON board_events
      BEGIN
        SELECT RAISE(ABORT, 'simulated_gate_update_fail');
      END
    `);
    try {
      await assert.rejects(
        () => env.rpc.call('fieldRecord/confirm', { id: recBId }),
        /simulated_gate_update_fail/,
      );
    } finally {
      env.store.kernelDb.run('DROP TRIGGER IF EXISTS temp.fail_board_event_payload_update');
    }

    // Full rollback verified: field_records still draft, roster.md untouched, gate still pending with draft
    assert.equal(env.store.fieldRecord(recBId)!.status, 'draft');
    assert.equal(env.store.fieldRecord(recBId)!.decidedAt, null);
    assert.equal(fs.readFileSync(env.rosterPath, 'utf8'), rosterBeforeFail);
    const snapAfterFail = await env.rpc.call('task/get', { taskId });
    assert.equal(snapAfterFail.pendingTalentGates?.length, 1);
    const gatePayload2 = snapAfterFail.pendingTalentGates![0]!.payload as FieldRecordBatchGatePayload;
    assert.equal(gatePayload2.status, 'pending');
    assert.equal(gatePayload2.records[0]!.status, 'draft');

    // Subsequent decideBatch using the refreshed card's drafts succeeds (NO stuck conflict!)
    const decided2 = await env.rpc.call('fieldRecord/decideBatch', {
      taskId, gateSeq: gateSeq2, decision: 'confirm_all',
      expectedDrafts: gatePayload2.records.filter((r) => r.status === 'draft').map((r) => ({ recordId: r.id, summary: r.summary })),
    });
    assert.equal(decided2.confirmed.length, 1);
    assert.equal(env.store.fieldRecord(recBId)!.status, 'confirmed');
    assert.ok(fs.readFileSync(env.rosterPath, 'utf8').includes('乙原子回滚核验摘要'));
    const snapFinal = await env.rpc.call('task/get', { taskId });
    assert.deepEqual(snapFinal.pendingTalentGates ?? [], []);
  } finally {
    await env.cleanup();
  }
});
