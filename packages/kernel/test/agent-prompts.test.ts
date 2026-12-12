import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Seat, Task } from '@swarmide/shared';
import { toolsForRole } from '../src/mcp/tools';
import { buildSystemPrompt, formatMailboxBatch } from '../src/orchestrator/prompts';
import { makeEnv } from './helpers/flow';

const task: Task = {
  id: 'tsk_example' as Task['id'],
  title: '测试',
  projectId: null,
  projectDir: null,
  status: 'active',
  contract: null,
  integrationBranch: null,
  baseSha: null,
  leadSeatId: 'seat_example' as Seat['id'],
  createdAt: 0 as Task['createdAt'],
  updatedAt: 0 as Task['updatedAt'],
};
const seat: Seat = {
  id: task.leadSeatId,
  taskId: task.id,
  handle: '岗位',
  role: 'lead',
  roleCategory: 'lead',
  access: 'write',
  charter: { responsibility: '', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
  model: { backend: 'claude-code', modelId: 'sonnet', effort: null },
  permission: 'auto_edit',
  lifecycle: 'active',
  runtime: 'idle',
  checks: [],
  currentSessionId: null,
  worktree: null,
  lastReadSeq: null,
  statusReason: null,
  createdAt: task.createdAt,
  dismissedAt: null,
};

test('fixed seat instructions stay within a UTF-8 budget in both roles with or without lead full access', () => {
  for (const role of ['lead', 'member'] as const) {
    const length = Buffer.byteLength(buildSystemPrompt(task, { ...seat, role }, null));
    const budget = role === 'lead' ? 2400 : 1900;
    assert.ok(length <= budget, `${role}: ${length} bytes exceeds ${budget}`);
  }
});

test('task contracts, seat charters and experience are included outside the fixed prompt budget', () => {
  const contract = { doneCriteria: ['验收值'], constraints: ['约束值'], outOfScope: ['排除值'] };
  const charter = {
    ...seat.charter,
    responsibility: '职责值',
    deliverables: ['交付值'],
    ownedPaths: ['负责路径'],
    forbidden: ['禁止路径'],
  };
  const prompt = buildSystemPrompt({ ...task, contract }, { ...seat, charter }, '经验条目');
  for (const fragment of [
    '职责：职责值',
    '交付物：交付值',
    '负责目录/文件：负责路径',
    '禁止修改：禁止路径',
    '任务完成标准：验收值',
    '硬约束：约束值',
    '明确不做：排除值',
    '经验条目',
  ]) {
    assert.ok(prompt.includes(fragment), `Missing prompt context: ${fragment}`);
  }
});

test('the member prompt points to the verdict tool for review criteria', () => {
  const prompt = buildSystemPrompt(task, { ...seat, role: 'member' });
  assert.match(prompt, /review_verdict/);
  assert.doesNotMatch(prompt, /审查分级红线/);

  const verdict = toolsForRole('member').find(({ name }) => name === 'review_verdict');
  assert.ok(verdict);
  assert.match(verdict.description, /real use or normal maintenance.*stated architecture.*data loss\/corruption.*build\/test failures/);
  assert.match(verdict.description, /style preferences.*synthetic edge cases.*in suggestions/);
});

test('formatMailboxBatch appends review convergence guidance only for round >= 2 review requests', async (t) => {
  const env = makeEnv();
  t.after(() => env.cleanup());
  const { task: created } = await env.orch.createTask({
    title: '复审收敛测试',
    projectDir: null,
    lead: { backend: 'codex', modelId: 'm', effort: null },
    permission: 'ask',
  });
  const author = env.store.tasks.getSeat(created.id, created.leadSeatId)!;

  const r1 = env.store.board.appendEvent({
    taskId: created.id,
    kind: 'review_request',
    from: { kind: 'seat', seatId: author.id },
    fromSnapshot: { handle: author.handle, backend: author.model.backend, modelId: author.model.modelId },
    body: '提交第 1 轮审查：初始实现',
    refs: [],
    payload: { assignmentId: 'asg_1', round: 1, deliverySha: 'a'.repeat(40), previousDeliverySha: null, diffStat: '' },
    createdAt: 2 as Task['createdAt'],
  });
  const r2 = env.store.board.appendEvent({
    taskId: created.id,
    kind: 'review_request',
    from: { kind: 'seat', seatId: author.id },
    fromSnapshot: { handle: author.handle, backend: author.model.backend, modelId: author.model.modelId },
    body: '提交第 2 轮审查：修复阻断项',
    refs: [r1.seq],
    payload: { assignmentId: 'asg_1', round: 2, deliverySha: 'b'.repeat(40), previousDeliverySha: 'a'.repeat(40), diffStat: '' },
    createdAt: 3 as Task['createdAt'],
  });

  const batch1 = formatMailboxBatch(env.store, created.id, [r1.seq]).text;
  assert.doesNotMatch(batch1, /复审收敛准则/);

  const batch2 = formatMailboxBatch(env.store, created.id, [r2.seq]).text;
  assert.match(batch2, /\[复审收敛准则\]/);
  assert.match(batch2, /第 2 轮复审/);
  assert.match(batch2, /上轮阻断项/);
  assert.match(batch2, /suggestions/);
});
