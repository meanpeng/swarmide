/**
 * Delivery read model (contract 0.3.3): `delivery/list`, `delivery/diff`, `TaskSnapshot.assignments`,
 * `TaskSummary.failedSeatCount`. Real Git repo for diffs; non-Git / no-commit cases return a reason, never an empty diff.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AbsPath, AssignmentId, BoardSeq, ReviewRequestPayload, Seat, SeatId, StaffingRow, TaskId } from '@swarmide/shared';
import { emptyCharter, Store } from '../src/db/store';
import { DeliveryReader, splitUnifiedDiff } from '../src/orchestrator/assignments/deliveries';
import { RpcDispatcher } from '../src/rpc/dispatcher';
import { gitOrThrow } from '../src/worktree/git';
import { useEnv, newTask } from './helpers/flow';

function seat(taskId: TaskId, id: string, handle: string, role: 'lead' | 'member'): Seat {
  return {
    id: id as SeatId,
    taskId,
    handle,
    role,
    roleCategory: role === 'lead' ? 'lead' : 'impl',
    charter: emptyCharter(),
    model: { backend: 'codex', modelId: 'm', effort: 'high' },
    permission: 'ask',
    access: 'write',
    lifecycle: 'active',
    runtime: 'idle',
    checks: [],
    currentSessionId: null,
    worktree: null,
    lastReadSeq: null,
    statusReason: null,
    createdAt: 1,
    dismissedAt: null,
  };
}

function row(handle: string): StaffingRow {
  return {
    handle,
    charter: { ...emptyCharter(), responsibility: handle },
    model: { backend: 'codex', modelId: 'm', effort: null },
    access: 'read',
    checks: [],
  };
}

test('splitUnifiedDiff: per-file status and counts, binary has no patch body', () => {
  const raw = [
    'diff --git a/a.txt b/a.txt',
    'index 1..2 100644',
    '--- a/a.txt',
    '+++ b/a.txt',
    '@@ -1 +1,2 @@',
    ' x',
    '+y',
    '',
    'diff --git a/n.txt b/n.txt',
    'new file mode 100644',
    'index 0..3',
    '--- /dev/null',
    '+++ b/n.txt',
    '@@ -0,0 +1 @@',
    '+new',
    '',
    'diff --git a/d.txt b/d.txt',
    'deleted file mode 100644',
    'index 3..0',
    '--- a/d.txt',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-gone',
    '',
    'diff --git a/i.png b/i.png',
    'new file mode 100644',
    'Binary files /dev/null and b/i.png differ',
    '',
  ].join('\n');
  const { files } = splitUnifiedDiff(raw);
  assert.deepEqual(
    files.map((f) => [f.path, f.status, f.additions, f.deletions, f.unifiedDiff === null]),
    [
      ['a.txt', 'modified', 1, 0, false],
      ['n.txt', 'added', 1, 0, false],
      ['d.txt', 'deleted', 0, 1, false],
      ['i.png', 'added', 0, 0, true],
    ],
  );
});

test('real repo: list/diff of deliveries, baseline chain, merged status, missing commit, no commit', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-deliv-'));
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  const store = new Store(':memory:');
  try {
    await gitOrThrow(repo, ['init', '-b', 'main']);
    await gitOrThrow(repo, ['config', 'user.name', 'T']);
    await gitOrThrow(repo, ['config', 'user.email', 't@example.com']);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
    await gitOrThrow(repo, ['add', '-A']);
    await gitOrThrow(repo, ['commit', '-m', 'base']);
    const base = (await gitOrThrow(repo, ['rev-parse', 'HEAD'])).trim();
    fs.writeFileSync(path.join(repo, 'a.txt'), 'one\ntwo\n');
    fs.writeFileSync(path.join(repo, 'b.txt'), 'bee\n');
    await gitOrThrow(repo, ['add', '-A']);
    await gitOrThrow(repo, ['commit', '-m', 'first delivery']);
    const d1 = (await gitOrThrow(repo, ['rev-parse', 'HEAD'])).trim();
    fs.writeFileSync(path.join(repo, 'b.txt'), 'bee\nbop\n');
    await gitOrThrow(repo, ['add', '-A']);
    await gitOrThrow(repo, ['commit', '-m', 'second delivery']);
    const d2 = (await gitOrThrow(repo, ['rev-parse', 'HEAD'])).trim();
    // Pretend main only has d1: d2 is integrated elsewhere but not merged.
    await gitOrThrow(repo, ['branch', 'swarm-int', d2]);
    await gitOrThrow(repo, ['reset', '--hard', d1]);

    const taskId = 'tsk_d1' as TaskId;
    store.tx(() => {
      store.tasks.insertTask({
        id: taskId,
        title: 't',
        projectId: null,
        projectDir: repo,
        status: 'active',
        leadSeatId: 'seat_lead' as SeatId,
        createdAt: 1,
        updatedAt: 1,
      });
      store.tasks.insertSeat(seat(taskId, 'seat_lead', '主控', 'lead'));
      store.tasks.insertSeat(seat(taskId, 'seat_a', '作者', 'member'));
      store.tasks.insertSeat(seat(taskId, 'seat_c', '审查', 'member'));
    });
    store.tasks.updateTaskExt(taskId, { repoRoot: repo, targetBranch: 'main' });
    const mk = (id: string, state: 'working' | 'accepted' | 'in_review', sha: string | null, at: number) =>
      store.workflow.insertAssignment({
        title: `任务 ${id}`,
        id: id as AssignmentId,
        taskId,
        seatId: 'seat_a' as SeatId,
        brief: `[派活 -> @作者] 任务 ${id}\n详情`,
        state,
        reviewRound: 1,
        checkerSeatIds: ['seat_c' as SeatId],
        deliverySha: sha,
        createdAt: at,
        updatedAt: at + 5,
      });
    mk('asg1', 'accepted', d1, 10);
    mk('asg2', 'accepted', d2, 20);
    mk('asg3', 'working', null, 30);
    mk('asg4', 'working', 'no-git-commit', 40);
    mk('asg5', 'working', 'f'.repeat(40), 50);
    store.workflow.insertVerdict('v1', {
      assignmentId: 'asg2' as AssignmentId,
      taskId,
      checkerSeatId: 'seat_c' as SeatId,
      round: 1,
      reviewedSha: d2,
      verdict: 'changes_requested',
      blockers: [{ file: 'b.txt', line: 2, repro: 'npm t', why: '多余的行' }],
      suggestions: ['可选'],
      createdAt: 25,
    });
    const reader = new DeliveryReader(store);

    const list = await reader.list(taskId);
    assert.deepEqual(
      list.map((d) => [d.assignmentId, d.status]),
      [
        ['asg1', 'merged'],
        ['asg2', 'accepted'],
        ['asg3', 'working'],
        ['asg4', 'working'],
        ['asg5', 'working'],
      ],
    );
    assert.equal(list[1]!.title, '任务 asg2');
    assert.equal(list[1]!.authorHandle, '作者');
    assert.deepEqual(list[1]!.checkerHandles, ['审查']);
    assert.equal(list[1]!.blockers[0]!.file, 'b.txt');
    assert.equal(list[1]!.latestVerdict?.checkerHandle, '审查');
    assert.equal(list[0]!.diffStats?.files, 2);
    assert.equal(list[1]!.diffStats?.files, 1);
    const summary = await reader.list(taskId, true);
    assert.deepEqual(
      summary.slice(0, 2).map((d) => d.status),
      ['merge_unknown', 'merge_unknown'],
    );
    assert.equal(summary[1]!.deliverySha, d2);
    assert.equal(summary[1]!.diffStats, null);

    store.tasks.updateTaskExt(taskId, { targetBranch: 'missing-target' });
    assert.deepEqual(
      (await reader.list(taskId)).slice(0, 2).map((d) => d.status),
      ['merge_unknown', 'merge_unknown'],
    );
    store.tasks.updateTaskExt(taskId, { targetBranch: 'main' });

    // asg1: no worktree row, so the baseline falls back to the first parent (= base).
    const diff1 = await reader.diff(taskId, 'asg1' as AssignmentId);
    assert.ok(diff1.ok);
    if (diff1.ok) {
      assert.equal(diff1.baseSha, base);
      assert.deepEqual(diff1.files.map((f) => f.path).sort(), ['a.txt', 'b.txt']);
    }
    // asg2 starts from the same seat's previous delivery (d1), not from the base.
    const reviewContext = await reader.candidateContext(store.workflow.getAssignment(taskId, 'asg2' as AssignmentId)!, d2);
    assert.equal(reviewContext.baseSha, d1);
    assert.deepEqual(reviewContext.changedPaths, { paths: ['b.txt'], total: 1 });
    assert.match(reviewContext.diffStat ?? '', /b\.txt/);
    const diff2 = await reader.diff(taskId, 'asg2' as AssignmentId);
    assert.ok(diff2.ok);
    if (diff2.ok) {
      assert.equal(diff2.baseSha, d1);
      assert.deepEqual(
        diff2.files.map((f) => [f.path, f.additions]),
        [['b.txt', 1]],
      );
      assert.match(diff2.files[0]!.unifiedDiff ?? '', /\+bop/);
    }
    const none = await reader.diff(taskId, 'asg3' as AssignmentId);
    assert.equal(none.ok ? null : none.reason, 'no_commit');
    const placeholder = await reader.diff(taskId, 'asg4' as AssignmentId);
    assert.equal(placeholder.ok ? null : placeholder.reason, 'no_commit');
    const missing = await reader.diff(taskId, 'asg5' as AssignmentId);
    assert.equal(missing.ok ? null : missing.reason, 'commit_missing');
    await assert.rejects(reader.diff(taskId, 'nope' as AssignmentId), /not found/);

    const inFlight = reader.list(taskId);
    store.workflow.updateAssignment(taskId, 'asg3' as AssignmentId, { state: 'cancelled' }, 100);
    assert.ok(!(await inFlight).some((d) => d.assignmentId === 'asg3'), 'Git I/O must not return a cancelled delivery');
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('non-git task: delivery/diff says not_git; snapshot carries assignments; summary counts failed seats', async (t) => {
  const env = useEnv(t);
  const { taskId, leadId } = await newTask(env, 'antigravity');
  const prop = env.orch.proposeStaffing(taskId, leadId, 'r', [row('作者'), row('审查')]);
  const { seats } = await env.orch.decideStaffing({ taskId, proposalSeq: prop.proposalSeq, decision: 'approve' });
  const author = seats.find((s) => s.handle === '作者')!;
  const { assignmentId } = (await env.orch.handleMcpTool({ taskId, seatId: leadId, role: 'lead' }, 'assign', {
    title: '实现登录',
    seatHandle: '作者',
    brief: '实现登录\n要求：覆盖测试',
    checkers: ['审查'],
  })) as { assignmentId: AssignmentId };

  const rpc = new RpcDispatcher(env.orch);
  const snap = await rpc.call('task/get', { taskId });
  assert.deepEqual(
    snap.assignments?.map((a) => [a.authorSeatId, a.title, a.state, a.reviewRound]),
    [[author.id, '实现登录', 'working', 0]],
  );

  const list = await rpc.call('delivery/list', { taskId });
  assert.equal(list.length, 1);
  assert.equal(list[0]!.status, 'working');
  assert.equal(list[0]!.diffStats, null);
  const d = await rpc.call('delivery/diff', { taskId, assignmentId });
  assert.equal(d.ok, false);
  if (!d.ok) assert.equal(d.reason, 'not_git');

  assert.equal((await rpc.call('task/list', {}))[0]!.failedSeatCount, 0);
  env.store.tasks.updateSeat(taskId, author.id, { runtime: 'failed' });
  assert.equal((await rpc.call('task/list', {}))[0]!.failedSeatCount, 1);
  env.store.tasks.updateSeat(taskId, author.id, { runtime: 'quota_blocked' });
  assert.equal((await rpc.call('task/list', {}))[0]!.failedSeatCount, 1);
});

test('reused seat review request and delivery diff only include current assignment changes after other merges', async (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-reused-seat-'));
  const env = useEnv(t);
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  await gitOrThrow(repo, ['init', '-b', 'main']);
  await gitOrThrow(repo, ['config', 'user.name', 'T']);
  await gitOrThrow(repo, ['config', 'user.email', 't@example.invalid']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'init\n');
  await gitOrThrow(repo, ['add', '.']);
  await gitOrThrow(repo, ['commit', '-m', 'init']);

  const snap = await env.orch.createTask({
    title: '席位复用基线',
    projectDir: repo as AbsPath,
    lead: { backend: 'antigravity', modelId: 'm', effort: null },
    permission: 'ask',
  });
  const taskId = snap.task.id,
    leadId = snap.task.leadSeatId;
  const lead = { taskId, seatId: leadId, role: 'lead' as const };
  const prop = env.orch.proposeStaffing(taskId, leadId, '两人并行', [
    { ...row('成员A'), access: 'write' },
    { ...row('成员B'), access: 'write' },
    row('审查'),
  ]);
  const { seats } = await env.orch.decideStaffing({ taskId, proposalSeq: prop.proposalSeq, decision: 'approve' });
  const seatA = seats.find((s) => s.handle === '成员A')!;
  const seatB = seats.find((s) => s.handle === '成员B')!;
  const checker = seats.find((s) => s.handle === '审查')!;
  const ctxA = { taskId, seatId: seatA.id, role: 'member' as const };
  const ctxB = { taskId, seatId: seatB.id, role: 'member' as const };
  const ctxChecker = { taskId, seatId: checker.id, role: 'member' as const };

  // 1) Assignment 1 on seatA -> submit -> approve -> accept_and_merge
  const a1 = (await env.orch.handleMcpTool(lead, 'assign', {
    title: '第一单',
    seatHandle: '成员A',
    brief: '新增 a1.txt',
    checkers: ['审查'],
  })) as { assignmentId: AssignmentId };
  const wtA = env.store.runtime.worktree(taskId, seatA.id)!.path;
  fs.writeFileSync(path.join(wtA, 'a1.txt'), 'from a1\n');
  const sub1 = (await env.orch.handleMcpTool(ctxA, 'submit_for_review', {
    assignmentId: a1.assignmentId,
    summary: '提交第一单',
  })) as { deliverySha: string };
  await env.orch.handleMcpTool(ctxChecker, 'review_verdict', {
    assignmentId: a1.assignmentId,
    round: 1,
    reviewedSha: sub1.deliverySha,
    verdict: 'approve',
  });
  await env.orch.handleMcpTool(lead, 'accept_and_merge', { assignmentId: a1.assignmentId });

  // 2) SeatB lands b1.txt on integration between seatA's assignments
  const b1 = (await env.orch.handleMcpTool(lead, 'assign', {
    title: '他人改动',
    seatHandle: '成员B',
    brief: '新增 b1.txt',
    checkers: ['审查'],
  })) as { assignmentId: AssignmentId };
  const wtB = env.store.runtime.worktree(taskId, seatB.id)!.path;
  fs.writeFileSync(path.join(wtB, 'b1.txt'), 'from b1\n');
  const subB = (await env.orch.handleMcpTool(ctxB, 'submit_for_review', {
    assignmentId: b1.assignmentId,
    summary: '提交 b1',
  })) as { deliverySha: string };
  await env.orch.handleMcpTool(ctxChecker, 'review_verdict', {
    assignmentId: b1.assignmentId,
    round: 1,
    reviewedSha: subB.deliverySha,
    verdict: 'approve',
  });
  await env.orch.handleMcpTool(lead, 'accept_and_merge', { assignmentId: b1.assignmentId });

  // 3) Reused seatA gets Assignment 2 -> syncs integration -> modifies only a2.txt
  const a2 = (await env.orch.handleMcpTool(lead, 'assign', {
    title: '第二单',
    seatHandle: '成员A',
    brief: '新增 a2.txt',
    checkers: ['审查'],
  })) as { assignmentId: AssignmentId; seq: BoardSeq };
  const assign2Event = env.store.board.getEvent(taskId, a2.seq)!;
  const assign2BaseSha = (assign2Event.payload as { baseSha?: string }).baseSha!;
  assert.ok(assign2BaseSha);
  fs.writeFileSync(path.join(wtA, 'a2.txt'), 'from a2\n');
  const sub2 = (await env.orch.handleMcpTool(ctxA, 'submit_for_review', {
    assignmentId: a2.assignmentId,
    summary: '提交第二单',
  })) as { deliverySha: string };

  const [req2] = env.store.board.reviewRoundEvents(taskId, a2.assignmentId, 1);
  const p2 = req2!.payload as ReviewRequestPayload;
  assert.equal(p2.baseSha, assign2BaseSha);
  assert.deepEqual(p2.changedPaths, { paths: ['a2.txt'], total: 1 });
  assert.match(p2.diffStat, /a2\.txt/);
  assert.doesNotMatch(p2.diffStat, /a1\.txt|b1\.txt/);

  const rpc = new RpcDispatcher(env.orch);
  const diff2 = await rpc.call('delivery/diff', { taskId, assignmentId: a2.assignmentId });
  assert.ok(diff2.ok);
  if (diff2.ok) {
    assert.equal(diff2.baseSha, assign2BaseSha);
    assert.deepEqual(
      diff2.files.map((f) => f.path),
      ['a2.txt'],
    );
  }
  const candidateDiff = (await env.orch.handleMcpTool(ctxChecker, 'read_review_candidate', {
    assignmentId: a2.assignmentId,
    round: 1,
    reviewedSha: sub2.deliverySha,
    diffPath: '*',
  })) as { diff: string };
  assert.match(candidateDiff.diff, /a2\.txt/);
  assert.doesNotMatch(candidateDiff.diff, /a1\.txt|b1\.txt/);

  // Approve and merge a2 so we can test edge cases on seatA
  await env.orch.handleMcpTool(ctxChecker, 'review_verdict', {
    assignmentId: a2.assignmentId,
    round: 1,
    reviewedSha: sub2.deliverySha,
    verdict: 'approve',
  });
  await env.orch.handleMcpTool(lead, 'accept_and_merge', { assignmentId: a2.assignmentId });

  // 4) Empty-change submission on a new assignment (allowEmptyRange): baseSha == deliverySha, empty diffStat/changedPaths
  const a3 = (await env.orch.handleMcpTool(lead, 'assign', {
    title: '空变更单',
    seatHandle: '成员A',
    brief: '无改动测试',
    checkers: ['审查'],
  })) as { assignmentId: AssignmentId; seq: BoardSeq };
  const assign3BaseSha = (env.store.board.getEvent(taskId, a3.seq)!.payload as { baseSha?: string }).baseSha!;
  const sub3 = (await env.orch.handleMcpTool(ctxA, 'submit_for_review', {
    assignmentId: a3.assignmentId,
    summary: '无新改动',
  })) as { deliverySha: string };
  const p3 = env.store.board.reviewRoundEvents(taskId, a3.assignmentId, 1)[0]!.payload as ReviewRequestPayload;
  assert.equal(p3.baseSha, assign3BaseSha);
  assert.equal(sub3.deliverySha, assign3BaseSha);
  assert.deepEqual(p3.changedPaths, { paths: [], total: 0 });
  assert.equal(p3.diffStat, '');
  const diff3 = await rpc.call('delivery/diff', { taskId, assignmentId: a3.assignmentId });
  assert.ok(diff3.ok);
  if (diff3.ok) {
    assert.equal(diff3.baseSha, assign3BaseSha);
    assert.equal(diff3.headSha, assign3BaseSha);
    assert.deepEqual(diff3.files, []);
  }
  const list3 = await rpc.call('delivery/list', { taskId });
  const row3 = list3.find((d) => d.assignmentId === a3.assignmentId);
  assert.deepEqual(row3?.diffStats, { files: 0, additions: 0, deletions: 0 });
  const candidateDiff3 = (await env.orch.handleMcpTool(ctxChecker, 'read_review_candidate', {
    assignmentId: a3.assignmentId,
    round: 1,
    reviewedSha: sub3.deliverySha,
    diffPath: '*',
  })) as { diff: string };
  assert.equal(candidateDiff3.diff, '');
  await env.orch.handleMcpTool(ctxChecker, 'review_verdict', {
    assignmentId: a3.assignmentId,
    round: 1,
    reviewedSha: sub3.deliverySha,
    verdict: 'approve',
  });

  // 5) Mid-assignment sync_worktree merging integration: assign baseSha remains valid ancestor
  const a4 = (await env.orch.handleMcpTool(lead, 'assign', {
    title: '中途同步单',
    seatHandle: '成员A',
    brief: '新增 a4.txt',
    checkers: ['审查'],
  })) as { assignmentId: AssignmentId; seq: BoardSeq };
  const assign4BaseSha = (env.store.board.getEvent(taskId, a4.seq)!.payload as { baseSha?: string }).baseSha!;
  // SeatB lands b2.txt on integration while seatA is working on a4
  const b2 = (await env.orch.handleMcpTool(lead, 'assign', {
    title: '并行改动2',
    seatHandle: '成员B',
    brief: '新增 b2.txt',
    checkers: ['审查'],
  })) as { assignmentId: AssignmentId };
  fs.writeFileSync(path.join(wtB, 'b2.txt'), 'from b2\n');
  const subB2 = (await env.orch.handleMcpTool(ctxB, 'submit_for_review', {
    assignmentId: b2.assignmentId,
    summary: '提交 b2',
  })) as { deliverySha: string };
  await env.orch.handleMcpTool(ctxChecker, 'review_verdict', {
    assignmentId: b2.assignmentId,
    round: 1,
    reviewedSha: subB2.deliverySha,
    verdict: 'approve',
  });
  await env.orch.handleMcpTool(lead, 'accept_and_merge', { assignmentId: b2.assignmentId });
  await env.orch.handleMcpTool(lead, 'sync_worktree', { seatHandle: '成员A' });
  fs.writeFileSync(path.join(wtA, 'a4.txt'), 'from a4\n');
  const sub4 = (await env.orch.handleMcpTool(ctxA, 'submit_for_review', {
    assignmentId: a4.assignmentId,
    summary: '提交 a4',
  })) as { deliverySha: string };
  const p4 = env.store.board.reviewRoundEvents(taskId, a4.assignmentId, 1)[0]!.payload as ReviewRequestPayload;
  assert.equal(p4.baseSha, assign4BaseSha);
  // Range starts at assign4BaseSha, so it includes both author's a4.txt and b2.txt synced in mid-assignment,
  // while excluding all pre-assignment changes (a1.txt, a2.txt, b1.txt).
  assert.match(p4.diffStat, /a4\.txt/);
  assert.match(p4.diffStat, /b2\.txt/);
  assert.doesNotMatch(p4.diffStat, /a1\.txt|a2\.txt|b1\.txt/);
  await env.orch.handleMcpTool(ctxChecker, 'review_verdict', {
    assignmentId: a4.assignmentId,
    round: 1,
    reviewedSha: sub4.deliverySha,
    verdict: 'approve',
  });

  // 6) Self-initiated submit_for_review without an assign event falls back to prev deliverySha
  fs.writeFileSync(path.join(wtA, 'self.txt'), 'self initiated\n');
  const subSelf = (await env.orch.handleMcpTool(ctxA, 'submit_for_review', {
    title: '自主提审',
    summary: '新增 self.txt',
    checker: '审查',
  })) as { assignmentId: AssignmentId; deliverySha: string };
  const pSelf = env.store.board.reviewRoundEvents(taskId, subSelf.assignmentId, 1)[0]!.payload as ReviewRequestPayload;
  assert.equal(pSelf.baseSha, sub4.deliverySha);
  assert.deepEqual(pSelf.changedPaths, { paths: ['self.txt'], total: 1 });
  assert.match(pSelf.diffStat, /self\.txt/);
  assert.doesNotMatch(pSelf.diffStat, /a1\.txt|a4\.txt/);
  await env.orch.handleMcpTool(ctxChecker, 'review_verdict', {
    assignmentId: subSelf.assignmentId,
    round: 1,
    reviewedSha: subSelf.deliverySha,
    verdict: 'approve',
  });

  // 7) If candidateContext cannot compute diffStat (e.g. git diff --stat fails/times out),
  // review_request must leave diffStat empty instead of falling back to commitRes.diffStat (wt.baseSha..head).
  const a5 = (await env.orch.handleMcpTool(lead, 'assign', {
    title: '统计失败不回填旧统计',
    seatHandle: '成员A',
    brief: '新增 a5.txt',
    checkers: ['审查'],
  })) as { assignmentId: AssignmentId; seq: BoardSeq };
  const assign5BaseSha = (env.store.board.getEvent(taskId, a5.seq)!.payload as { baseSha?: string }).baseSha!;
  const origCandidateContext = DeliveryReader.prototype.candidateContext;
  t.mock.method(
    DeliveryReader.prototype,
    'candidateContext',
    async function (this: DeliveryReader, identity: Parameters<DeliveryReader['candidateContext']>[0], deliverySha: string) {
      const res = await origCandidateContext.call(this, identity, deliverySha);
      return { baseSha: res.baseSha, changedPaths: res.changedPaths };
    },
  );
  fs.writeFileSync(path.join(wtA, 'a5.txt'), 'from a5\n');
  await env.orch.handleMcpTool(ctxA, 'submit_for_review', {
    assignmentId: a5.assignmentId,
    summary: '提交 a5',
  });
  const p5 = env.store.board.reviewRoundEvents(taskId, a5.assignmentId, 1)[0]!.payload as ReviewRequestPayload;
  assert.equal(p5.baseSha, assign5BaseSha);
  assert.deepEqual(p5.changedPaths, { paths: ['a5.txt'], total: 1 });
  assert.equal(p5.diffStat, '');
});
