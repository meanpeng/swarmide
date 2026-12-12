import assert from 'node:assert/strict';
import test from 'node:test';
import { TASK_SNAPSHOT_FIELDS, type AssignmentView } from '@swarmide/shared';
import { createScenario } from './helpers/scenario-dsl';

const hireTeam = async (t: Parameters<typeof createScenario>[0]) => {
  const scenario = createScenario(t);
  const task = await (
    await scenario.createTask()
  ).hire(
    { handle: '作者', backend: 'codex', modelId: 'm', access: 'read' },
    { handle: '审查', backend: 'antigravity', modelId: 'm', access: 'read' },
  );
  return { scenario, task };
};

test('assignment timeline projection follows rounds from typed payloads and pushes each change', async (t) => {
  const { scenario, task } = await hireTeam(t);
  const assignment = await task.assign('作者', '[派活 -> @作者] 一段与标题无关的正文\n细节', ['审查'], '核对交付范围');
  const round1 = await assignment.submit('第一轮');
  await round1.verdict('审查', 'changes_requested', { blockers: [{ file: 'a.ts', line: 1, repro: '运行 a', why: '缺少校验' }] });
  const round2 = await assignment.submit('第二轮');
  await round2.verdict('审查', 'approve');

  const snapshot = scenario.env.orch.getTaskSnapshot(task.task.id);
  assert.deepEqual(Object.keys(snapshot).sort(), [...TASK_SNAPSHOT_FIELDS].sort());
  const [view] = snapshot.assignments;
  assert.ok(view);
  assert.equal(view.title, '核对交付范围', 'title comes from the explicit assign argument, not from the brief');
  assert.equal(view.state, 'accepted');
  assert.equal(typeof view.handoffSeq, 'number');
  assert.deepEqual(
    view.rounds.map((r) => [r.round, r.verdict, r.blockers, typeof r.requestSeq, typeof r.verdictSeq]),
    [
      [1, 'changes_requested', 1, 'number', 'number'],
      [2, 'approve', 0, 'number', 'number'],
    ],
  );
  assert.deepEqual(
    view.rounds.map((r) => r.earlierBlockers),
    [0, 1],
  );
  assert.equal(view.totalBlockers, 1);

  const pushed = scenario.env.emitted
    .filter((e) => e.event === 'assignment/updated')
    .map((e) => (e.payload as { assignment: AssignmentView }).assignment);
  assert.ok(pushed.length >= 2, 'each transition pushes the changed assignment');
  assert.equal(pushed.at(-1)?.state, 'accepted');
  assert.equal(pushed.at(-1)?.rounds[1]?.earlierBlockers, 1);
  assert.ok(pushed.every((a) => a.title === '核对交付范围'));
});

test('direct handoffs have typed recipient and placement without creating an assignment', async (t) => {
  const { scenario, task } = await hireTeam(t);
  const receipt = (await task.call('作者', 'handoff', { to: '审查', summary: '请复核工作区' })) as { seq: number };
  const event = scenario.env.store.board.page(task.task.id, undefined, 30).find((row) => row.seq === receipt.seq);
  assert.equal(event?.kind, 'handoff');
  assert.deepEqual(event?.payload, {
    type: 'handoff',
    seatId: task.seat('审查').id,
    anchor: { task: true },
    links: { seat: task.seat('审查').id },
    severity: 'info',
  });
  assert.deepEqual(event.to, [task.seat('审查').id]);
  assert.deepEqual(scenario.env.orch.getTaskSnapshot(task.task.id).assignments, []);
});

test('assign requires an explicit title; a delivery without a prior assignment must name itself', async (t) => {
  const { scenario, task } = await hireTeam(t);
  const lead = { taskId: task.task.id, seatId: task.task.leadSeatId, role: 'lead' as const };
  await assert.rejects(scenario.env.orch.handleMcpTool(lead, 'assign', { seatHandle: '作者', brief: '做点事' }), /title/);
  await assert.rejects(scenario.env.orch.handleMcpTool(lead, 'assign', { seatHandle: '作者', brief: '做点事', title: '   ' }), /title/);

  const author = { taskId: task.task.id, seatId: task.seat('作者').id, role: 'member' as const };
  await assert.rejects(scenario.env.orch.handleMcpTool(author, 'submit_for_review', { summary: '自发的交付' }), /交付标题/);
  await scenario.env.orch.handleMcpTool(author, 'submit_for_review', { summary: '自发的交付', title: '补充调研结论' });
  const views = scenario.env.orch.getTaskSnapshot(task.task.id).assignments ?? [];
  assert.deepEqual(
    views.map((v) => [v.title, v.handoffSeq, v.rounds.length]),
    [['补充调研结论', null, 1]],
  );
});

test('multi-checker rounds require quorum and count duplicate blockers once', async (t) => {
  const { scenario, task } = await hireTeam(t);
  await task.hire({ handle: '复核', backend: 'codex', modelId: 'm', access: 'read' });
  const assignment = await task.assign('作者', '核对交付', ['审查', '复核'], '多审');
  const getRound = (round: number) =>
    scenario.env.orch.getTaskSnapshot(task.task.id).assignments[0]!.rounds.find((r) => r.round === round)!;
  const first = await assignment.submit('第一轮');
  const blocker = { file: 'a.ts', line: 2, repro: '运行测试', why: '缺少边界处理' };
  await first.verdict('审查', 'changes_requested', { blockers: [blocker] });
  await first.verdict('复核', 'changes_requested', { blockers: [blocker] });
  assert.equal(getRound(1).blockers, 1);
  assert.equal(getRound(1).verdict, 'changes_requested');
  const feedback = await task.expectEvent('handoff', (e) => (e.payload as { type?: string } | null)?.type === 'review_round_feedback');
  assert.equal((feedback.payload as { title: string }).title, '多审');

  const second = await assignment.submit('第二轮');
  await second.verdict('审查', 'approve');
  assert.equal(getRound(2).verdict, null);
  await second.verdict('复核', 'approve');
  assert.equal(getRound(2).verdict, 'approve');
  assert.equal(getRound(1).blockers, 1);
});
