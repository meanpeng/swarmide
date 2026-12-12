import type { BackendKind, BackendModelList, BoardSeq, ModelRef, ModelScorecard } from '@swarmide/shared';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { Store } from '../src/db/store';
import { Coordinator as Orchestrator } from '../src/orchestrator/coordinator';
import { RpcDispatcher } from '../src/rpc/dispatcher';
import { gitOrThrow } from '../src/worktree/git';
import { WorktreeManager } from '../src/worktree/manager';
import { makeFakeAdapters } from './helpers/flow';
import { approveDelivery, assignDelivery, createTalentTask, proposeTalentStaffing, seatSpec, submitDelivery } from './helpers/talent';

async function initGitRepo(dir: string): Promise<void> {
  fs.mkdirSync(dir, { recursive: true });
  await gitOrThrow(dir, ['init', '-b', 'main']);
  await gitOrThrow(dir, ['config', 'user.email', 'test@swarmide.local']);
  await gitOrThrow(dir, ['config', 'user.name', 'SwarmIDE Test']);
  fs.writeFileSync(path.join(dir, 'shared.txt'), 'line1\nline2\n', 'utf8');
  await gitOrThrow(dir, ['add', '.']);
  await gitOrThrow(dir, ['commit', '-m', 'init']);
}

function makeRealEnv(t: TestContext, opts: { startMs?: number; models?: Partial<Record<BackendKind, BackendModelList['models']>> } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-talent-'));
  const dbPath = path.join(tmpDir, 'swarm.db');
  let clock = opts.startMs ?? Date.UTC(2026, 11, 5, 10, 0, 0);
  const now = () => clock;
  const advance = (ms: number) => {
    clock += ms;
    return clock;
  };

  const store = new Store(dbPath);
  const adapters = makeFakeAdapters(false);
  for (const adapter of Object.values(adapters)) {
    const { backend } = adapter;
    const list = opts.models?.[backend] ?? [];
    adapter.listModels = async () => ({ backend, models: list, fetchedAt: now(), error: null });
  }
  const { 'claude-code': claude, codex, antigravity: agy } = adapters;
  const worktrees = new WorktreeManager(store, { worktreeRoot: path.join(tmpDir, 'wt') });
  const orch = new Orchestrator(store, adapters, worktrees, null, {
    dataDir: path.join(tmpDir, 'data'),
    experienceMirrorEnabled: false,
    now,
  });
  const rpc = new RpcDispatcher(orch);
  t.after(async () => {
    await orch.shutdown();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  return { tmpDir, store, orch, rpc, claude, codex, agy, now, advance };
}

test('Scorecards attribute execution to the pinned model and exclude mixed-model deliveries', async (t) => {
  const env = makeRealEnv(t);
  const repoDir = path.join(env.tmpDir, 'alpha-repo');
  await initGitRepo(repoDir);

  const created = await createTalentTask(env.orch, '敏感内部项目标题', repoDir);
  const taskId = created.task.id;
  const leadCtx = created.leadCtx;

  // Hire author with effort suffix in modelId (`gemini-4-neon-high`, effort: null -> extracted to 'high') and reviewer
  const staffed = await proposeTalentStaffing(env.orch, leadCtx, [
    seatSpec('开发', '核心实现', { backend: 'antigravity', modelId: 'gemini-4-neon-high', effort: null }, 'write'),
    seatSpec('审查', '代码审查', { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' }, 'read', ['开发']),
  ]);
  const devId = staffed.seats.find((s) => s.handle === '开发')!.id;
  const revId = staffed.seats.find((s) => s.handle === '审查')!.id;
  const devCtx = { taskId, seatId: devId, role: 'member' as const };
  const revCtx = { taskId, seatId: revId, role: 'member' as const };

  // Initial hire segment extracts effort='high' and canonical profileKey
  const segs0 = env.store.execution.segmentsOfSeat(taskId, devId);
  assert.equal(segs0.length, 1);
  assert.equal(segs0[0]!.profileKey, 'antigravity::gemini-4-neon');
  assert.equal(segs0[0]!.effort, 'high');
  assert.equal(segs0[0]!.reason, 'hire');

  // Idle for 30 minutes before actual work (must NOT inflate activeWorkMinutes)
  env.advance(30 * 60_000);

  // Delivery 1: completed cleanly under segment 1 (gemini-4-neon-high) with 4 minutes of real turn execution
  const asg1 = await assignDelivery(env.orch, leadCtx, '开发', '实现功能一', ['审查']);
  // Wait for executeTurn to finish open() + send() before advancing the clock and emitting turn_end
  for (let i = 0; i < 100 && env.agy.sent.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
  const devHandle1 = env.agy.sent.at(-1)?.handle;
  assert.ok(devHandle1, 'expected dev turn to start on antigravity adapter');
  env.advance(4 * 60_000);
  env.agy.finish(devHandle1, 'end_turn', {
    inputTokens: 100,
    outputTokens: 321,
    cachedInputTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: null,
  });
  for (let i = 0; i < 100 && env.store.tasks.getSeat(taskId, devId)!.runtime !== 'idle'; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(env.store.tasks.getSeat(taskId, devId)!.runtime, 'idle');

  const devWt1 = env.store.runtime.worktree(taskId, devId)!;
  fs.writeFileSync(path.join(devWt1.path, 'f1.txt'), 'ok1\n', 'utf8');
  const sub1 = await submitDelivery(env.orch, devCtx, asg1, '完成功能一');
  // Verify board_events.fromSnapshot carries effort
  const reqEv1 = env.store.execution.seatEventsOfKind(taskId, devId, 'review_request')[0]!;
  const fullReqEv1 = env.store.board.getEvent(taskId, reqEv1.seq as BoardSeq)!;
  assert.equal(fullReqEv1.fromSnapshot?.effort, null);
  assert.equal(fullReqEv1.fromSnapshot?.modelId, 'gemini-4-neon-high');

  env.advance(60_000);
  await approveDelivery(env.orch, revCtx, asg1, 1, sub1);
  await env.orch.handleMcpTool(leadCtx, 'accept_and_merge', { assignmentId: asg1.assignmentId });

  const reviewerSession = env.store.tasks.getSeat(taskId, revId)?.currentSessionId;
  const reviewerTurn = env.codex.sent.find(({ handle }) => handle.sessionId === reviewerSession);
  assert.ok(reviewerTurn);
  await env.orch.handleMcpTool(leadCtx, 'switch_model', {
    seatHandle: '审查',
    backend: 'codex',
    modelId: 'gpt-6.2-sol',
    effort: 'medium',
  });
  env.codex.finish(reviewerTurn.handle);
  for (let i = 0; i < 100 && env.store.tasks.getSeat(taskId, revId)?.runtime !== 'idle'; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(env.store.tasks.getSeat(taskId, revId)?.runtime, 'idle');

  // Switch dev to codex / gpt-6.2-astra (xhigh) -> opens segment 2
  env.advance(5 * 60_000);
  await env.orch.handleMcpTool(leadCtx, 'switch_model', {
    seatHandle: '开发',
    backend: 'codex',
    modelId: 'gpt-6.2-astra',
    effort: 'xhigh',
  });
  const segs1 = env.store.execution.segmentsOfSeat(taskId, devId);
  assert.equal(segs1.length, 2);
  assert.ok(segs1[0]!.endedAt !== null);
  assert.equal(segs1[1]!.profileKey, 'codex::gpt-6.2-astra');
  assert.equal(segs1[1]!.effort, 'xhigh');
  assert.equal(segs1[1]!.reason, 'switch');

  // Delivery 2: starts under segment 2 (gpt-6.2-astra), gets changes_requested, then switches to segment 3 (gemini-4-neon-medium) mid-delivery!
  env.advance(60_000);
  const asg2 = await assignDelivery(env.orch, leadCtx, '开发', '实现功能二', ['审查']);
  env.advance(60_000);
  fs.writeFileSync(path.join(devWt1.path, 'f2.txt'), 'draft\n', 'utf8');
  const sub2r1 = await submitDelivery(env.orch, devCtx, asg2, '功能二初版');
  const reqEv2 = env.store.board.getEvent(
    taskId,
    env.store.execution.seatEventsOfKind(taskId, devId, 'review_request').at(-1)!.seq as BoardSeq,
  )!;
  assert.equal(reqEv2.fromSnapshot?.effort, 'xhigh');

  env.advance(60_000);
  await env.orch.handleMcpTool(revCtx, 'review_verdict', {
    assignmentId: asg2.assignmentId,
    round: 1,
    reviewedSha: sub2r1.deliverySha,
    verdict: 'changes_requested',
    blockers: [{ file: 'f2.txt', line: 1, repro: 'check', why: '未处理边界' }],
    suggestions: [],
  });

  // Mid-delivery switch to gemini-4-neon (medium) -> segment 3
  env.advance(60_000);
  await env.orch.handleMcpTool(leadCtx, 'switch_model', {
    seatHandle: '开发',
    backend: 'antigravity',
    modelId: 'gemini-4-neon',
    effort: 'medium',
  });
  const segs2 = env.store.execution.segmentsOfSeat(taskId, devId);
  assert.equal(segs2.length, 3);

  env.advance(60_000);
  fs.writeFileSync(path.join(devWt1.path, 'f2.txt'), 'fixed\n', 'utf8');
  const sub2r2 = await submitDelivery(env.orch, devCtx, asg2, '功能二修复');
  env.advance(60_000);
  await approveDelivery(env.orch, revCtx, asg2, 2, sub2r2);
  await env.orch.handleMcpTool(leadCtx, 'accept_and_merge', { assignmentId: asg2.assignmentId });

  const observed = (await env.orch.handleMcpTool(leadCtx, 'model_scorecard_get', {
    backend: 'antigravity',
    modelId: 'gemini-4-neon',
  })) as Pick<ModelScorecard, 'slices'>;
  const scorecards = await env.rpc.call('model/scorecards', {});
  assert.deepEqual(scorecards.find(({ modelId }) => modelId === 'gemini-4-neon')?.slices, observed.slices);
  env.agy.listModels = async () => ({
    backend: 'antigravity',
    fetchedAt: env.now(),
    error: null,
    models: [{ modelId: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['medium', 'high'], isDefault: true }],
  });
  const resources = (await env.orch.handleMcpTool(leadCtx, 'check_resources', { refresh: false })) as {
    backends: { backend: BackendKind; models: { modelId: string; scorecard?: string }[] }[];
  };
  assert.match(resources.backends.find(({ backend }) => backend === 'antigravity')?.models[0]?.scorecard ?? '', /首审 1\/1/);
  assert.deepEqual(observed.slices.find((slice) => slice.effort === 'high')?.firstReview, { passed: 1, total: 1 });
  assert.equal(observed.slices.find((slice) => slice.effort === 'high')?.activeWorkMinutes, 4);
  assert.deepEqual(observed.slices.find((slice) => slice.effort === 'medium')?.firstReview, { passed: 0, total: 0 });
  const health = await env.rpc.call('task/metrics', { taskId });
  assert.deepEqual(health.firstReview, { passed: 1, total: 2 });
  assert.equal(health.acceptedDeliveries, 2);
  assert.deepEqual(health.firstReviewByPanel, [
    { reviewers: [{ backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' }], missingVerdicts: 0, passed: 1, total: 1 },
    { reviewers: [{ backend: 'codex', modelId: 'gpt-6.2-sol', effort: 'medium' }], missingVerdicts: 0, passed: 0, total: 1 },
  ]);
  assert.equal(health.outputByBackend.antigravity?.tokens, 321);
  assert.equal(health.outputByBackend.antigravity?.reportedTurns, 1);
  assert.equal(health.mcpCalls.knowledgeReads, 1);
  assert.equal(health.mcpCalls.knowledgeWrites, 0);
  assert.ok(health.mcpCalls.total > 1);
  assert.deepEqual((await env.rpc.call('task/metrics', { taskId })).mcpCalls, health.mcpCalls);
});

test('Staffing approval edits update the initial segment before the seat starts', async (t) => {
  const env = makeRealEnv(t);
  const { task, leadCtx } = await createTalentTask(env.orch, '招聘审批', null, 'ask');
  const model: ModelRef = { backend: 'codex', modelId: 'gpt-proposed', effort: null };
  const original = seatSpec('成员', '设计方案', model, 'read', [], 'design');
  // The MCP tool hires immediately; the user-edit path stays reachable through the service until step 6.
  const { proposalSeq } = env.orch.proposeStaffing(task.id, leadCtx.seatId, '招聘', [original]);
  const proposed = env.store.tasks.seatByHandle(task.id, original.handle);
  assert.ok(proposed);
  const initial = env.store.execution.openSegment(task.id, proposed.id);
  assert.equal(initial?.roleCategory, 'design');

  const revised = seatSpec(original.handle, '验收功能', { ...model, modelId: 'gpt-approved' }, 'read', [], 'verify');
  await env.orch.decideStaffing({ taskId: task.id, proposalSeq, decision: 'approve', rows: [revised] });
  const segments = env.store.execution.segmentsOfSeat(task.id, proposed.id);
  assert.deepEqual(
    segments.map(({ id, modelId, roleCategory }) => [id, modelId, roleCategory]),
    [[initial?.id, 'gpt-approved', 'verify']],
  );
});

test('Scorecards use explicit roleCategory and ignore handle or responsibility wording', async (t) => {
  const env = makeRealEnv(t);
  const { task, leadCtx } = await createTalentTask(env.orch, '显式岗位分类', null, 'full_access');
  const model: ModelRef = { backend: 'codex', modelId: 'gpt-explicit-role', effort: null };
  const {
    seats: [hybrid],
  } = await proposeTalentStaffing(env.orch, leadCtx, [seatSpec('实现兼审查', '负责核心实现并参与交叉审查', model, 'write', [], 'impl')]);
  assert.ok(hybrid);
  assert.equal(hybrid.roleCategory, 'impl');
  assert.equal(env.store.execution.openSegment(task.id, hybrid.id)?.roleCategory, 'impl');

  // Revising responsibility text or renaming without changing roleCategory must keep impl and not split segments.
  await env.orch.renameSeat(task.id, hybrid.id, '代码审查员');
  const segments = env.store.execution.segmentsOfSeat(task.id, hybrid.id);
  assert.equal(segments.length, 1);
  assert.equal(segments[0]?.roleCategory, 'impl');
});
