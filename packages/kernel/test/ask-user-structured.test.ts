import { gatesInLane } from './helpers/attention';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import {
  defaultAskUserAnswers,
  parseGatePayload,
  recommendedOptionIndex,
  type AskUserGatePayload,
  type BoardSeq,
  type Seat,
  type TaskId,
} from '@swarmide/shared';
import { waitFor } from './helpers/adapters';
import { useEnv, send, type Env } from './helpers/flow';

const rows = [
  {
    handle: '开发',
    access: 'write',
    permission: 'ask',
    model: { backend: 'antigravity', modelId: 'm' },
    charter: { responsibility: '实现' },
  },
];
type Asked = { seq: BoardSeq; status: string; autoResolveAt?: number; timeoutSeconds?: number; decisionOwner?: string };

async function fullAccessTask(t: TestContext, { mockCountdown = false } = {}) {
  const clock = t.mock.timers;
  if (mockCountdown) {
    clock.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    t.after(() => clock.reset());
  }
  const env = useEnv(t);
  const { task } = await env.orch.createTask({
    projectDir: null,
    lead: { backend: 'claude-code', modelId: 'm', effort: null },
    permission: 'full_access',
  });
  const call = (seatId: string, tool: string, args: Record<string, unknown> = {}) =>
    env.orch.handleMcpTool({ taskId: task.id, seatId: seatId as never, role: seatId === task.leadSeatId ? 'lead' : 'member' }, tool, args);
  return { env, taskId: task.id, lead: task.leadSeatId, call, clock };
}
const gateOf = (env: Env, taskId: TaskId, seq: BoardSeq) =>
  env.store.board.getEvent(taskId, seq)!.payload as AskUserGatePayload & Record<string, unknown>;

test('parseGatePayload: only the questions/answers shape is accepted; top-level single-question fields are dropped', () => {
  const single = parseGatePayload({
    type: 'ask_user',
    status: 'pending',
    questions: [{ question: '选哪个？', options: ['A', 'B'], multiSelect: true }],
  });
  assert.equal(single?.type, 'ask_user');
  if (single?.type !== 'ask_user') return;
  assert.deepEqual(single.questions, [{ question: '选哪个？', options: ['A', 'B'], multiSelect: true }]);
  assert.equal(single.autoResolveAt, undefined);
  assert.equal(
    parseGatePayload({ type: 'ask_user', status: 'pending', question: '选哪个？', options: ['A', 'B'] }),
    null,
    'payload without questions is rejected',
  );

  const closed = parseGatePayload({
    type: 'ask_user',
    status: 'resolved',
    questions: [{ question: 'q', options: [] }],
    resolution: '已收口',
    answer: 'x',
    selectedOption: null,
    decidedAt: 5,
    receiptSeq: 9,
  });
  assert.equal(closed?.type === 'ask_user' && closed.status, 'resolved');
  assert.equal(closed?.type === 'ask_user' && closed.resolution, '已收口');
  assert.equal(closed && 'answer' in closed, false);
  assert.equal(closed && 'selectedOption' in closed, false);

  const multi = parseGatePayload({
    type: 'ask_user',
    status: 'resolved',
    questions: [
      { question: '首题', options: ['A', 'B'], recommendedIndex: 1 },
      { question: '次题', options: [], recommendedIndex: 3 },
    ],
    autoResolveAt: null,
    timeoutSeconds: 120,
    timeoutPaused: true,
    resolvedBy: 'timeout',
    answers: [{ questionIndex: 0, selectedOptions: ['B'] }, { questionIndex: 1, selectedOptions: [], skipped: true }, { bad: 1 }],
  });
  assert.equal(multi?.type, 'ask_user');
  if (multi?.type !== 'ask_user') return;
  assert.equal(multi.questions?.length, 2);
  assert.equal(multi.questions?.[0]?.recommendedIndex, 1);
  assert.equal(multi.questions?.[1]?.recommendedIndex, undefined, 'out-of-range recommendedIndex is dropped');
  assert.equal(multi.resolvedBy, 'timeout');
  assert.equal(multi.autoResolveAt, null);
  assert.equal(multi.timeoutPaused, true);
  assert.equal(multi.answers?.length, 2);
  assert.equal(parseGatePayload({ type: 'ask_user', status: 'pending', questions: [] }), null);
});

test('recommendedOptionIndex / defaultAskUserAnswers priority: explicit index, (Recommended) label, first option, skipped', () => {
  assert.equal(recommendedOptionIndex({ options: ['a', 'b', 'c'], recommendedIndex: 2 }), 2);
  assert.equal(recommendedOptionIndex({ options: ['a', '（推荐）b', 'c'] }), 1);
  assert.equal(recommendedOptionIndex({ options: ['a', '(Recommended) b'] }), 1);
  assert.equal(recommendedOptionIndex({ options: ['a', 'b'] }), 0);
  assert.equal(recommendedOptionIndex({ options: ['a'], recommendedIndex: 9 }), 0);
  assert.equal(recommendedOptionIndex({ options: [] }), null);
  assert.deepEqual(
    defaultAskUserAnswers([
      { question: 'q', options: [] },
      { question: 'q2', options: ['x', 'y'], recommendedIndex: 1 },
    ]),
    [
      { questionIndex: 0, selectedOptions: [], skipped: true },
      { questionIndex: 1, selectedOptions: ['y'] },
    ],
  );
});

test('full access: member ask_user goes to the lead (no timeout); lead ask_user is user-facing with a 120s countdown', async (t) => {
  const { env, taskId, lead, call } = await fullAccessTask(t);
  const {
    seats: [dev],
  } = (await call(lead, 'propose_staffing', { rows })) as { seats: Seat[] };
  const memberAsk = (await call(dev!.id, 'ask_user', { questions: [{ question: '选哪个？', options: ['一', '二'] }] })) as Asked;
  assert.equal(memberAsk.decisionOwner, 'lead');
  assert.equal(gateOf(env, taskId, memberAsk.seq).autoResolveAt, undefined);
  const before = Date.now();
  const leadAsk = (await call(lead, 'ask_user', { questions: [{ question: '用哪个方案？', options: ['A', 'B'] }] })) as Asked;
  assert.equal(leadAsk.status, 'pending');
  assert.equal(leadAsk.decisionOwner, undefined);
  assert.equal(leadAsk.timeoutSeconds, 120);
  const p = gateOf(env, taskId, leadAsk.seq);
  assert.ok(p.autoResolveAt! >= before + 120_000 && p.autoResolveAt! <= Date.now() + 120_000);
  assert.deepEqual(p.questions, [{ question: '用哪个方案？', options: ['A', 'B'] }]);
  const custom = (await call(lead, 'ask_user', { questions: [{ question: 'q', options: ['x'] }], timeoutSeconds: 5 })) as Asked;
  assert.equal(custom.timeoutSeconds, 30, 'timeoutSeconds is clamped to 30..600');
  const snap = gatesInLane(env.orch.getTaskSnapshot(taskId), 'decision') ?? [];
  assert.deepEqual(
    snap.map((g) => g.id),
    [leadAsk.seq, custom.seq],
  );
});

test('ask_user validates structured input and rejects the removed top-level single-question form', async (t) => {
  const { env, taskId, lead, call } = await fullAccessTask(t);
  await assert.rejects(call(lead, 'ask_user', {}), /questions/);
  await assert.rejects(call(lead, 'ask_user', { question: '旧版', options: ['a'] }), /questions/);
  await assert.rejects(call(lead, 'ask_user', { questions: [{ options: ['a'] }] }), /questions\[0\]\.question/);
  await assert.rejects(call(lead, 'ask_user', { questions: [{ question: 'q', options: ['a'], recommendedIndex: 1 }] }), /recommendedIndex/);
  await assert.rejects(call(lead, 'ask_user', { questions: Array.from({ length: 7 }, (_, i) => ({ question: `q${i}` })) }), /最多/);
  const deduped = (await call(lead, 'ask_user', {
    questions: [{ question: '去重', options: ['a', 'a', ' b '], multiSelect: true }],
  })) as Asked;
  assert.deepEqual(gateOf(env, taskId, deduped.seq).questions, [{ question: '去重', options: ['a', 'b'], multiSelect: true }]);
});

test('structured answers: single/multi select, custom text, skip, validation, idempotent repeat and first-wins conflict', async (t) => {
  const { env, taskId, lead, call } = await fullAccessTask(t);
  const ask = (await call(lead, 'ask_user', {
    questions: [
      { question: '范围', options: ['全部', '核心'], recommendedIndex: 1 },
      { question: '附加项', options: ['文档', '测试', '示例'], multiSelect: true },
      { question: '补充说明' },
    ],
  })) as Asked;
  const bad = (answers: never) => env.orch.answerAskUser({ taskId, gateSeq: ask.seq, answers });
  assert.throws(() => bad([{ questionIndex: 3, selectedOptions: [] }] as never), /questionIndex/);
  assert.throws(() => bad([{ questionIndex: 0, selectedOptions: ['全部', '核心'] }] as never), /单选/);
  assert.throws(() => bad([{ questionIndex: 0, selectedOptions: ['不存在'] }] as never), /不在问题 1/);
  assert.throws(() => bad([{ questionIndex: 0, selectedOptions: [] }] as never), /需要选择/);
  assert.throws(() => env.orch.answerAskUser({ taskId, gateSeq: ask.seq } as never), /answers is required/);
  const answers = [
    { questionIndex: 0, selectedOptions: ['核心'] },
    { questionIndex: 1, selectedOptions: ['文档', '测试'], customText: '另加性能' },
    { questionIndex: 2, selectedOptions: [], skipped: true },
  ];
  const res = env.orch.answerAskUser({ taskId, gateSeq: ask.seq, answers });
  assert.equal(res.resolvedBy, 'user');
  assert.equal('selectedOption' in res, false);
  const receipt = env.store.board.getEvent(taskId, res.receiptSeq)!;
  assert.match(receipt.body, /共 3 题/);
  assert.match(receipt.body, /1\. 范围：核心/);
  assert.match(receipt.body, /2\. 附加项：文档、测试（补充：另加性能）/);
  assert.match(receipt.body, /3\. 补充说明：（已跳过）/);
  const p = gateOf(env, taskId, ask.seq);
  assert.equal(p.status, 'resolved');
  assert.equal(p.resolvedBy, 'user');
  assert.equal(p.autoResolveAt, null);
  assert.deepEqual(
    p.answers,
    answers.map((a) => ({ ...a })),
  );
  assert.equal(env.orch.answerAskUser({ taskId, gateSeq: ask.seq, answers }).receiptSeq, res.receiptSeq, 'same answers are idempotent');
  assert.throws(
    () => env.orch.answerAskUser({ taskId, gateSeq: ask.seq, answers: [{ questionIndex: 0, selectedOptions: ['全部'] }] }),
    /已回答/,
  );
  const parsed = parseGatePayload(p);
  assert.equal(parsed?.type === 'ask_user' && parsed.answers?.length, 3);
});

test('single-question answers: option and free text are both written as answers[]', async (t) => {
  const { env, taskId, lead, call } = await fullAccessTask(t);
  const ask = (await call(lead, 'ask_user', { questions: [{ question: '格式？', options: ['JSON', 'YAML'] }] })) as Asked;
  assert.throws(
    () => env.orch.answerAskUser({ taskId, gateSeq: ask.seq, answers: [{ questionIndex: 0, selectedOptions: ['没有'] }] }),
    /候选项/,
  );
  const first = env.orch.answerAskUser({ taskId, gateSeq: ask.seq, answers: [{ questionIndex: 0, selectedOptions: ['JSON'] }] });
  assert.match(env.store.board.getEvent(taskId, first.receiptSeq)!.body, /用户回答了.*JSON/);
  assert.equal(
    env.orch.answerAskUser({ taskId, gateSeq: ask.seq, answers: [{ questionIndex: 0, selectedOptions: ['JSON'] }] }).receiptSeq,
    first.receiptSeq,
  );
  const gate = gateOf(env, taskId, ask.seq);
  assert.deepEqual(gate.answers, [{ questionIndex: 0, selectedOptions: ['JSON'] }]);
  for (const key of ['question', 'options', 'multiSelect', 'answer', 'selectedOption', 'selectedOptions'])
    assert.equal(key in gate, false, `gate payload has no ${key}`);
  const receiptPayload = env.store.board.getEvent(taskId, first.receiptSeq)!.payload as Record<string, unknown>;
  assert.deepEqual(receiptPayload.answers, [{ questionIndex: 0, selectedOptions: ['JSON'] }]);
  for (const key of ['answer', 'selectedOption']) assert.equal(key in receiptPayload, false, `receipt payload has no ${key}`);
  const free = (await call(lead, 'ask_user', { questions: [{ question: '随便写' }] })) as Asked;
  env.orch.answerAskUser({ taskId, gateSeq: free.seq, answers: [{ questionIndex: 0, selectedOptions: [], customText: '自由文本' }] });
  assert.deepEqual(gateOf(env, taskId, free.seq).answers, [{ questionIndex: 0, selectedOptions: [], customText: '自由文本' }]);
  assert.match(env.store.board.getEvent(taskId, gateOf(env, taskId, free.seq).receiptSeq!)!.body, /自由文本/);
});

test('timeout adopts recommended options per question (index, label, first, skipped) and tells the lead', async (t) => {
  const { env, taskId, lead, call, clock } = await fullAccessTask(t, { mockCountdown: true });
  const ask = (await call(lead, 'ask_user', {
    questions: [
      { question: '显式', options: ['a', 'b', 'c'], recommendedIndex: 2 },
      { question: '标注', options: ['x', '（推荐）y'] },
      { question: '首项', options: ['m', 'n'] },
      { question: '无选项' },
    ],
  })) as Asked;
  clock.tick(119_999);
  assert.equal(gateOf(env, taskId, ask.seq).status, 'pending');
  clock.tick(1);
  const p = gateOf(env, taskId, ask.seq);
  assert.equal(p.status, 'resolved');
  assert.equal(p.resolvedBy, 'timeout');
  assert.equal(p.autoResolveAt, null);
  assert.deepEqual(p.answers, [
    { questionIndex: 0, selectedOptions: ['c'] },
    { questionIndex: 1, selectedOptions: ['（推荐）y'] },
    { questionIndex: 2, selectedOptions: ['m'] },
    { questionIndex: 3, selectedOptions: [], skipped: true },
  ]);
  const receipt = env.store.board.getEvent(taskId, p.receiptSeq!)!;
  assert.match(receipt.body, /\[用户 2 分钟未回复，已自动采纳推荐项\]/);
  assert.match(receipt.body, /按最优默认方案自行推进/);
  assert.throws(
    () => env.orch.answerAskUser({ taskId, gateSeq: ask.seq, answers: [{ questionIndex: 0, selectedOptions: ['a'] }] }),
    /不可更改/,
  );
});

test('user answer and timeout are mutually exclusive: whoever comes first wins and the timer is cleared', async (t) => {
  const { env, taskId, lead, call, clock } = await fullAccessTask(t, { mockCountdown: true });
  const first = (await call(lead, 'ask_user', { questions: [{ question: '谁先到？', options: ['A', 'B'] }], timeoutSeconds: 60 })) as Asked;
  clock.tick(59_000);
  const res = env.orch.answerAskUser({ taskId, gateSeq: first.seq, answers: [{ questionIndex: 0, selectedOptions: ['B'] }] });
  clock.tick(10 * 60_000);
  assert.equal(gateOf(env, taskId, first.seq).resolvedBy, 'user');
  assert.equal(gateOf(env, taskId, first.seq).receiptSeq, res.receiptSeq);
  assert.ok(
    !env.orch.boardPage(taskId, undefined, 200).some((e) => e.body.includes('自动采纳推荐项')),
    'no timeout receipt after the user answered',
  );

  const second = (await call(lead, 'ask_user', {
    questions: [{ question: '超时先到', options: ['A', 'B'] }],
    timeoutSeconds: 30,
  })) as Asked;
  clock.tick(30_000);
  assert.equal(gateOf(env, taskId, second.seq).resolvedBy, 'timeout');
  assert.throws(
    () => env.orch.answerAskUser({ taskId, gateSeq: second.seq, answers: [{ questionIndex: 0, selectedOptions: ['B'] }] }),
    /已回答/,
  );
  assert.equal(gateOf(env, taskId, second.seq).answers?.[0]?.selectedOptions[0], 'A');
});

test('pauseAskUserTimeout clears the countdown, is idempotent, and survives restart without auto-resolving', async (t) => {
  const { env, taskId, lead, call, clock } = await fullAccessTask(t, { mockCountdown: true });
  const ask = (await call(lead, 'ask_user', { questions: [{ question: '暂停我', options: ['A', 'B'] }] })) as Asked;
  clock.tick(60_000);
  const emittedBefore = env.emitted.length;
  const res = env.orch.pauseAskUserTimeout({ taskId, gateSeq: ask.seq });
  assert.deepEqual(res, { gateSeq: ask.seq, status: 'pending', timeoutPaused: true });
  const p = gateOf(env, taskId, ask.seq);
  assert.equal(p.timeoutPaused, true);
  assert.equal(p.autoResolveAt, null);
  assert.ok(env.emitted.slice(emittedBefore).some((e) => e.event === 'board/updated'));
  const emittedMid = env.emitted.length;
  assert.deepEqual(env.orch.pauseAskUserTimeout({ taskId, gateSeq: ask.seq }), res, 'idempotent');
  assert.equal(env.emitted.length, emittedMid, 'second pause emits nothing');
  clock.tick(10 * 60_000);
  assert.equal(gateOf(env, taskId, ask.seq).status, 'pending');
  await env.orch.reconcileOnStartup();
  clock.tick(10 * 60_000);
  assert.equal(gateOf(env, taskId, ask.seq).status, 'pending', 'paused gate is not revived by startup reconcile');
  env.orch.answerAskUser({ taskId, gateSeq: ask.seq, answers: [{ questionIndex: 0, selectedOptions: ['B'] }] });
  assert.deepEqual(env.orch.pauseAskUserTimeout({ taskId, gateSeq: ask.seq }).status, 'resolved');
  assert.throws(() => env.orch.pauseAskUserTimeout({ taskId, gateSeq: 9999 as BoardSeq }), /not found/);
});

test('startup rebuilds unexpired countdowns and executes expired ones; shutdown clears timers', async (t) => {
  const { env, taskId, lead, call, clock } = await fullAccessTask(t, { mockCountdown: true });
  const expired = (await call(lead, 'ask_user', { questions: [{ question: '已过期', options: ['A', 'B'] }] })) as Asked;
  const future = (await call(lead, 'ask_user', { questions: [{ question: '未过期', options: ['A', 'B'] }] })) as Asked;
  const now = Date.now();
  env.store.gates.updatePayload(taskId, expired.seq, 'pending', { ...gateOf(env, taskId, expired.seq), autoResolveAt: now - 1_000 });
  env.store.gates.updatePayload(taskId, future.seq, 'pending', { ...gateOf(env, taskId, future.seq), autoResolveAt: now + 5_000 });
  await env.orch.reconcileOnStartup();
  clock.tick(1);
  assert.equal(gateOf(env, taskId, expired.seq).resolvedBy, 'timeout');
  assert.equal(gateOf(env, taskId, future.seq).status, 'pending');
  clock.tick(5_000);
  assert.equal(gateOf(env, taskId, future.seq).resolvedBy, 'timeout');

  const later = (await call(lead, 'ask_user', { questions: [{ question: '关停前', options: ['A'] }] })) as Asked;
  await env.orch.shutdown();
  clock.tick(10 * 60_000);
  assert.equal(gateOf(env, taskId, later.seq).status, 'pending', 'shutdown cancelled the timer');
});

test('cancelAskUser closes the card, pauses the task, interrupts live sessions and does not wake the lead', async (t) => {
  const { env, taskId, lead, call } = await fullAccessTask(t);
  send(env, taskId, '开始吧', 'm1');
  await waitFor(() => env.claude.sent.length === 1, 'lead turn started');
  const ask = (await call(lead, 'ask_user', { questions: [{ question: '需要澄清', options: ['A', 'B'] }] })) as Asked;
  const deliveriesBefore = env.claude.sent.length;
  const res = await env.orch.cancelAskUser({ taskId, gateSeq: ask.seq });
  assert.equal(res.taskStatus, 'paused');
  assert.equal(env.store.tasks.getTask(taskId)?.status, 'paused');
  assert.ok(env.store.tasks.taskExt(taskId).pauseReason);
  const p = gateOf(env, taskId, ask.seq);
  assert.equal(p.status, 'resolved');
  assert.equal(p.resolvedBy, 'cancelled');
  assert.equal(p.autoResolveAt, null);
  assert.equal(p.receiptSeq, res.receiptSeq);
  const receipt = env.store.board.getEvent(taskId, res.receiptSeq)!;
  assert.equal(receipt.kind, 'system');
  assert.match(receipt.body, /用户关闭提问并暂停任务/);
  assert.equal(env.claude.interrupts.length, 1, 'active session interrupted');
  assert.ok(env.emitted.some((e) => e.event === 'task/updated'));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(env.claude.sent.length, deliveriesBefore, 'lead is not woken by the cancel receipt');
  const again = await env.orch.cancelAskUser({ taskId, gateSeq: ask.seq });
  assert.equal(again.receiptSeq, res.receiptSeq, 'idempotent');
  assert.throws(
    () => env.orch.answerAskUser({ taskId, gateSeq: ask.seq, answers: [{ questionIndex: 0, selectedOptions: ['A'] }] }),
    /关闭/,
  );
  const parsed = parseGatePayload(p);
  assert.equal(parsed?.type === 'ask_user' && parsed.resolvedBy, 'cancelled');
  // 用户再发消息即可恢复任务
  send(env, taskId, '继续', 'm2');
  assert.equal(env.store.tasks.getTask(taskId)?.status, 'active');
});

test('cancelAskUser clears a pending countdown and refuses to close an already answered question', async (t) => {
  const { env, taskId, lead, call, clock } = await fullAccessTask(t, { mockCountdown: true });
  const ask = (await call(lead, 'ask_user', { questions: [{ question: '关闭', options: ['A'] }] })) as Asked;
  await env.orch.cancelAskUser({ taskId, gateSeq: ask.seq });
  clock.tick(10 * 60_000);
  assert.equal(gateOf(env, taskId, ask.seq).resolvedBy, 'cancelled', 'timeout did not fire after cancel');
  const done = (await call(lead, 'ask_user', { questions: [{ question: '已答', options: ['A'] }] })) as Asked;
  env.orch.answerAskUser({ taskId, gateSeq: done.seq, answers: [{ questionIndex: 0, selectedOptions: ['A'] }] });
  await assert.rejects(env.orch.cancelAskUser({ taskId, gateSeq: done.seq }), /已回答/);
});

test('recommendedIndex binds to the caller’s original options array even when duplicates are dropped', async (t) => {
  const { env, taskId, lead, call, clock } = await fullAccessTask(t, { mockCountdown: true });
  const byLow = (await call(lead, 'ask_user', {
    questions: [{ question: 'q', options: ['A', 'A', 'B', 'C'], recommendedIndex: 2 }],
  })) as Asked;
  const byHigh = (await call(lead, 'ask_user', {
    questions: [{ question: 'q', options: ['A', 'A', 'B', 'C'], recommendedIndex: 3 }],
  })) as Asked;
  assert.deepEqual(gateOf(env, taskId, byLow.seq).questions, [{ question: 'q', options: ['A', 'B', 'C'], recommendedIndex: 1 }]);
  assert.deepEqual(gateOf(env, taskId, byHigh.seq).questions, [{ question: 'q', options: ['A', 'B', 'C'], recommendedIndex: 2 }]);
  await assert.rejects(
    call(lead, 'ask_user', { questions: [{ question: 'q', options: ['A', 'A'], recommendedIndex: 2 }] }),
    /recommendedIndex/,
  );
  clock.tick(120_000);
  assert.equal(gateOf(env, taskId, byLow.seq).answers?.[0]?.selectedOptions[0], 'B');
  assert.equal(gateOf(env, taskId, byHigh.seq).answers?.[0]?.selectedOptions[0], 'C');
});

test('a cancelled question records a resolution note and never accepts a later answer', async (t) => {
  const { env, taskId, lead, call } = await fullAccessTask(t);
  const ask = (await call(lead, 'ask_user', { questions: [{ question: '单题', options: ['A'] }] })) as Asked;
  await env.orch.cancelAskUser({ taskId, gateSeq: ask.seq });
  assert.equal(gateOf(env, taskId, ask.seq).resolution, '用户关闭了提问，任务已暂停');
  assert.equal(gateOf(env, taskId, ask.seq).answers, undefined);
  assert.throws(
    () => env.orch.answerAskUser({ taskId, gateSeq: ask.seq, answers: [{ questionIndex: 0, selectedOptions: ['A'] }] }),
    /已被用户关闭/,
  );
  assert.equal(gateOf(env, taskId, ask.seq).resolvedBy, 'cancelled');
});

test('cancelAskUser also cancels turns still starting up, so no model is launched after the task is paused', async (t) => {
  const { env, taskId, lead, call } = await fullAccessTask(t);
  const ask = (await call(lead, 'ask_user', { questions: [{ question: '待答', options: ['A'] }] })) as Asked;
  let release!: () => void;
  env.claude.openHold = new Promise<void>((r) => {
    release = r;
  });
  send(env, taskId, '启动一个回合', 'startup');
  await waitFor(
    () => env.orch.getTaskSnapshot(taskId).activeTurns?.some((t) => t.sessionId === null) === true,
    'turn is in its startup window',
  );
  const res = await env.orch.cancelAskUser({ taskId, gateSeq: ask.seq });
  assert.equal(res.taskStatus, 'paused');
  assert.deepEqual(env.orch.getTaskSnapshot(taskId).activeTurns, [], 'startup turn was released');
  assert.equal(env.store.tasks.getSeat(taskId, lead)?.runtime, 'idle');
  release();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(env.claude.sent.length, 0, 'adapter never receives the turn');
  assert.equal(env.store.tasks.getTask(taskId)?.status, 'paused');
  // 用户再发消息：任务恢复，被取消的投递与新消息一起送达
  env.claude.openHold = undefined;
  send(env, taskId, '继续', 'resume');
  await waitFor(() => env.claude.sent.length === 1, 'resumed turn starts');
  assert.match(env.claude.sent[0]!.input.text, /启动一个回合/);
});

test('timeout first, then the user submits the same selection: returns the existing receipt; a different one conflicts', async (t) => {
  const { env, taskId, lead, call, clock } = await fullAccessTask(t, { mockCountdown: true });
  const ask = (await call(lead, 'ask_user', { questions: [{ question: 'q', options: ['A', 'B'] }] })) as Asked;
  clock.tick(120_000);
  assert.equal(gateOf(env, taskId, ask.seq).resolvedBy, 'timeout');
  const same = env.orch.answerAskUser({ taskId, gateSeq: ask.seq, answers: [{ questionIndex: 0, selectedOptions: ['A'] }] });
  assert.equal(same.receiptSeq, gateOf(env, taskId, ask.seq).receiptSeq);
  assert.equal(same.resolvedBy, 'timeout');
  assert.throws(
    () => env.orch.answerAskUser({ taskId, gateSeq: ask.seq, answers: [{ questionIndex: 0, selectedOptions: ['B'] }] }),
    /不可更改/,
  );
});

test('cancelAskUser stops a turn that is bound to a session but still waiting for its checkpoint', async (t) => {
  const { env, taskId, lead, call } = await fullAccessTask(t);
  const ask = (await call(lead, 'ask_user', { questions: [{ question: '待答', options: ['A'] }] })) as Asked;
  // 真实 Git 检查点在此等待；这里在内部协作者上替换成可控的挂起，复现 sessionId 已绑定、send 尚未发出的窗口。
  let release!: () => void;
  const hold = new Promise<void>((r) => {
    release = r;
  });
  (env.orch as unknown as { checkpoints: { captureBefore: () => Promise<void> } }).checkpoints.captureBefore = () => hold;
  send(env, taskId, '等检查点的回合', 'capture-window');
  await waitFor(
    () => env.orch.getTaskSnapshot(taskId).activeTurns?.some((t) => t.sessionId !== null) === true,
    'turn is bound to a session and waiting for its checkpoint',
  );
  assert.equal(env.claude.sent.length, 0);
  const res = await env.orch.cancelAskUser({ taskId, gateSeq: ask.seq });
  assert.equal(res.taskStatus, 'paused');
  assert.deepEqual(env.orch.getTaskSnapshot(taskId).activeTurns, [], 'unsent turn was released');
  assert.equal(env.store.tasks.getSeat(taskId, lead)?.runtime, 'idle');
  release();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(env.claude.sent.length, 0, 'adapter never receives the turn');
  assert.deepEqual(env.orch.getTaskSnapshot(taskId).activeTurns, []);
  // 未发出的投递回到 pending：用户恢复后随新消息一起送达。
  send(env, taskId, '继续', 'resume-a');
  await waitFor(() => env.claude.sent.length === 1, 'resumed turn starts');
  assert.match(env.claude.sent[0]!.input.text, /等检查点的回合/);
});

test('cancelAskUser interrupts a turn whose send is still unconfirmed and does not redeliver it on resume', async (t) => {
  const { env, taskId, lead, call } = await fullAccessTask(t);
  const ask = (await call(lead, 'ask_user', { questions: [{ question: '待答', options: ['A'] }] })) as Asked;
  let release!: () => void;
  const hold = new Promise<void>((r) => {
    release = r;
  });
  let sending = false;
  env.claude.onSend = async () => {
    sending = true;
    await hold;
  };
  send(env, taskId, '发送中的回合', 'send-window');
  await waitFor(() => sending, 'adapter.send is in flight');
  assert.equal(env.claude.interrupts.length, 0);
  const res = await env.orch.cancelAskUser({ taskId, gateSeq: ask.seq });
  assert.equal(res.taskStatus, 'paused');
  assert.deepEqual(env.orch.getTaskSnapshot(taskId).activeTurns, [], 'in-flight turn was released');
  release();
  await waitFor(() => env.claude.interrupts.length === 1, 'interrupt is issued once send is confirmed');
  assert.deepEqual(env.orch.getTaskSnapshot(taskId).activeTurns, []);
  assert.equal(env.store.tasks.getTask(taskId)?.status, 'paused');
  // 已发出的投递结果未知，不重投。
  env.claude.onSend = undefined;
  send(env, taskId, '继续', 'resume-b');
  await waitFor(() => env.claude.sent.length === 2, 'resumed turn starts');
  assert.doesNotMatch(env.claude.sent[1]!.input.text, /发送中的回合/);
  assert.match(env.claude.sent[1]!.input.text, /继续/);
});

test('user resumes while the cancelled send is still unconfirmed: the seat stays blocked, the old turn_end cannot hit the new turn', async (t) => {
  const { env, taskId, lead, call } = await fullAccessTask(t);
  const ask = (await call(lead, 'ask_user', { questions: [{ question: '待答', options: ['A'] }] })) as Asked;
  let release!: () => void;
  const hold = new Promise<void>((r) => {
    release = r;
  });
  let sending = false;
  env.claude.onSend = async () => {
    sending = true;
    await hold;
  };
  send(env, taskId, '旧回合', 'old');
  await waitFor(() => sending, 'old send in flight');
  await env.orch.cancelAskUser({ taskId, gateSeq: ask.seq });
  env.claude.onSend = undefined;
  send(env, taskId, '继续', 'resume-early');
  assert.equal(env.store.tasks.getTask(taskId)?.status, 'active');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(env.claude.sent.length, 0, 'no new turn is started on the same session while the old send is unresolved');
  assert.deepEqual(env.orch.getTaskSnapshot(taskId).activeTurns, []);
  release();
  await waitFor(() => env.claude.sent.length === 2, 'new turn starts after the old launch settles');
  assert.equal(env.claude.interrupts.length, 1, 'only the old turn is interrupted');
  assert.match(env.claude.sent[1]!.input.text, /继续/);
  assert.doesNotMatch(env.claude.sent[1]!.input.text, /旧回合/);
  assert.equal(env.orch.getTaskSnapshot(taskId).activeTurns?.length, 1, 'the new turn survives the old turn_end');
  assert.equal(env.store.tasks.getSeat(taskId, lead)?.runtime, 'running');
});
