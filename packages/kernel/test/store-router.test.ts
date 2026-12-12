import assert from 'node:assert/strict';
import test from 'node:test';
import type { BoardSeq, Seat, SeatId, TaskId } from '@swarmide/shared';
import { emptyCharter, Store } from '../src/db/store';
import { evaluatePolicy } from '../src/orchestrator/policy';
import { resolveRoute } from '../src/orchestrator/mailbox/router';
import { databaseForTest } from './helpers/kernel';

function seedTask(store: Store, taskId: TaskId, title: string, leadId: SeatId): void {
  const now = 1_700_000_000_000;
  store.tx(() => {
    store.tasks.insertTask({
      id: taskId,
      title,
      projectId: null,
      projectDir: null,
      status: 'active',
      leadSeatId: leadId,
      createdAt: now,
      updatedAt: now,
    });
    store.tasks.insertSeat({
      id: leadId,
      taskId,
      handle: '主控',
      role: 'lead',
      roleCategory: 'lead',
      charter: emptyCharter(),
      model: { backend: 'claude-code', modelId: 'sonnet', effort: 'high' },
      permission: 'ask',
      access: 'write',
      lifecycle: 'active',
      runtime: 'idle',
      checks: [],
      currentSessionId: null,
      worktree: null,
      lastReadSeq: null,
      statusReason: null,
      createdAt: now,
      dismissedAt: null,
    });
    store.board.reindexTaskTitle(taskId, title);
  });
}

function addMember(store: Store, taskId: TaskId, id: SeatId, handle: string, lifecycle: Seat['lifecycle'] = 'active'): void {
  store.tasks.insertSeat({
    id,
    taskId,
    handle,
    role: 'member',
    roleCategory: 'impl',
    charter: emptyCharter(),
    model: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' },
    permission: 'ask',
    access: 'write',
    lifecycle,
    runtime: 'idle',
    checks: [],
    currentSessionId: null,
    worktree: null,
    lastReadSeq: null,
    statusReason: null,
    createdAt: 1_700_000_000_001,
    dismissedAt: lifecycle === 'dismissed' ? 1_700_000_000_002 : null,
  });
}

test('SQLite composite FK and active triggers block cross-task and non-active deliveries/mentions', () => {
  const store = new Store(':memory:');
  try {
    const tA = 'tsk_a' as TaskId,
      tB = 'tsk_b' as TaskId;
    seedTask(store, tA, '任务A', 'seat_lead_a' as SeatId);
    seedTask(store, tB, '任务B', 'seat_lead_b' as SeatId);
    addMember(store, tA, 'seat_be_a' as SeatId, '后端大师', 'active');
    addMember(store, tB, 'seat_be_b' as SeatId, '后端大师', 'active');
    addMember(store, tA, 'seat_prop_a' as SeatId, '待批岗', 'proposed');
    addMember(store, tA, 'seat_dead_a' as SeatId, '已解雇', 'dismissed');

    const evA = store.board.appendEvent({
      taskId: tA,
      kind: 'user_message',
      from: { kind: 'user' },
      body: '测试消息',
      createdAt: 1_700_000_000_010,
    });
    store.board.insertDelivery(tA, evA.seq, 'seat_be_a' as SeatId, 'direct');
    store.board.insertMention(tA, evA.seq, 'seat_be_a' as SeatId, 0, 5);
    assert.throws(() => store.board.insertDelivery(tA, evA.seq, 'seat_be_b' as SeatId, 'direct'), /mention_rejected|FOREIGN KEY/);
    assert.throws(() => store.board.insertMention(tA, evA.seq, 'seat_be_b' as SeatId, 0, 5), /mention_rejected|FOREIGN KEY/);
    assert.throws(() => store.board.insertDelivery(tA, evA.seq, 'seat_prop_a' as SeatId, 'direct'), /mention_rejected/);
    assert.throws(() => store.board.insertDelivery(tA, evA.seq, 'seat_dead_a' as SeatId, 'direct'), /mention_rejected/);

    databaseForTest(store).db.exec('DROP TRIGGER deliveries_require_active; DROP TRIGGER mentions_require_active;');
    assert.throws(() => store.board.insertDelivery(tA, evA.seq, 'seat_be_b' as SeatId, 'direct'), /FOREIGN KEY constraint failed/);
    assert.throws(() => store.board.insertMention(tA, evA.seq, 'seat_be_b' as SeatId, 0, 5), /FOREIGN KEY constraint failed/);
  } finally {
    store.close();
  }
});

test('dual-mode router & FTS5 trigram Chinese search (>= 3 chars) + LIKE fallback (< 3 chars)', () => {
  const store = new Store(':memory:');
  try {
    const tA = 'tsk_a' as TaskId,
      tB = 'tsk_b' as TaskId;
    seedTask(store, tA, '命令行记账工具重构', 'seat_lead_a' as SeatId);
    seedTask(store, tB, '任务B', 'seat_lead_b' as SeatId);
    addMember(store, tA, 'seat_be' as SeatId, '后端大师', 'active');
    addMember(store, tA, 'seat_fe' as SeatId, '前端大师', 'active');
    addMember(store, tA, 'seat_prop' as SeatId, '待批岗', 'proposed');
    addMember(store, tA, 'seat_gone' as SeatId, '已走岗', 'dismissed');
    addMember(store, tB, 'seat_other' as SeatId, '后端大师', 'active');

    assert.deepEqual(
      resolveRoute(store, {
        taskId: tA,
        text: '  @后端大师 帮我看下接口',
        mentions: [{ seatId: 'seat_be' as SeatId, handle: '后端大师', start: 2, end: 7 }],
        focusSeatId: null,
      }).route,
      { mode: 'direct', seatId: 'seat_be' },
    );
    assert.deepEqual(
      resolveRoute(store, {
        taskId: tA,
        text: '请让 @后端大师 先写接口',
        mentions: [{ seatId: 'seat_be' as SeatId, handle: '后端大师', start: 3, end: 8 }],
        focusSeatId: null,
      }).route,
      { mode: 'lead', mentions: ['seat_be'] },
    );
    assert.deepEqual(
      resolveRoute(store, {
        taskId: tA,
        text: '@后端大师 和 @前端大师 联调',
        mentions: [
          { seatId: 'seat_be' as SeatId, handle: '后端大师', start: 0, end: 5 },
          { seatId: 'seat_fe' as SeatId, handle: '前端大师', start: 8, end: 13 },
        ],
        focusSeatId: null,
      }).route,
      { mode: 'lead', mentions: ['seat_be', 'seat_fe'] },
    );
    assert.deepEqual(resolveRoute(store, { taskId: tA, text: '继续改测试', mentions: [], focusSeatId: 'seat_fe' as SeatId }).route, {
      mode: 'focus',
      seatId: 'seat_fe',
    });

    const rCross = resolveRoute(store, {
      taskId: tA,
      text: '@后端大师 测试',
      mentions: [{ seatId: 'seat_other' as SeatId, handle: '后端大师', start: 0, end: 5 }],
      focusSeatId: null,
    });
    assert.equal(rCross.route, null);
    assert.deepEqual(rCross.rejections, [{ seatId: 'seat_other', handle: '后端大师', reason: 'not_in_task' }]);

    const rInv = resolveRoute(store, {
      taskId: tA,
      text: '@待批岗 @已走岗 @不存在',
      mentions: [
        { seatId: 'seat_prop' as SeatId, handle: '待批岗', start: 0, end: 4 },
        { seatId: 'seat_gone' as SeatId, handle: '已走岗', start: 5, end: 9 },
        { seatId: 'seat_xxx' as SeatId, handle: '不存在', start: 10, end: 14 },
      ],
      focusSeatId: null,
    });
    assert.deepEqual(
      rInv.rejections.map((x) => x.reason),
      ['not_active', 'dismissed', 'unknown_seat'],
    );

    store.board.appendEvent({
      taskId: tA,
      kind: 'agent_message',
      from: { kind: 'seat', seatId: 'seat_lead_a' as SeatId },
      body: '发现严重缺陷：导出 CSV 会直接覆盖原账本文件',
      createdAt: 1_700_000_001_000,
    });
    assert.equal(store.board.search('覆盖原账本', 10)[0]!.seq, 1 as BoardSeq);
    assert.ok(store.board.search('账本', 10).some((h) => h.taskId === tA && h.snippet.includes('账本')));
  } finally {
    store.close();
  }
});

test('policy engine: hard gates, git commit denied, allowlist & swarm MCP auto-approved', () => {
  const base = { charter: { ...emptyCharter(), autoApproveCommands: ['npm test *'] }, writableRoot: '/wt/a', cwd: '/wt/a' };
  const push = evaluatePolicy({
    ...base,
    permission: 'full_access',
    raw: { tool: 'Bash', kind: 'command', swarmTool: false, input: { command: 'git push origin main' } },
    command: 'git push origin main',
    paths: [],
  });
  assert.equal(push.action, 'ask');
  assert.equal(push.hardGate, true);
  assert.equal(
    evaluatePolicy({
      ...base,
      permission: 'read_only',
      raw: { tool: 'Read', kind: 'other', swarmTool: false, input: {} },
      command: null,
      paths: ['/wt/a/.env.local'],
    }).action,
    'deny',
  );
  assert.equal(
    evaluatePolicy({
      ...base,
      permission: 'full_access',
      raw: { tool: 'Bash', kind: 'command', swarmTool: false, input: {} },
      command: 'git commit -m "hi"',
      paths: [],
    }).action,
    'deny',
  );
  assert.equal(
    evaluatePolicy({
      ...base,
      permission: 'ask',
      raw: { tool: 'Bash', kind: 'command', swarmTool: false, input: {} },
      command: 'npm test -- --watch=false',
      paths: [],
    }).action,
    'approve',
  );
  assert.equal(
    evaluatePolicy({
      ...base,
      permission: 'ask',
      raw: { tool: 'Bash', kind: 'command', swarmTool: false, input: {} },
      command: 'npm test && rm foo',
      paths: [],
    }).action,
    'ask',
  );
  assert.equal(
    evaluatePolicy({
      ...base,
      permission: 'read_only',
      raw: { tool: 'mcp__swarm__board_post', kind: 'mcp_tool', swarmTool: true, input: {} },
      command: null,
      paths: [],
    }).action,
    'approve',
  );
});
