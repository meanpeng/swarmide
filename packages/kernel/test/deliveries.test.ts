/**
 * Delivery read model (contract 0.3.3): `delivery/list`, `delivery/diff`, `TaskSnapshot.assignments`,
 * `TaskSummary.failedSeatCount`. Real Git repo for diffs; non-Git / no-commit cases return a reason, never an empty diff.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AssignmentId, Seat, SeatId, StaffingRow, TaskId } from '@swarmide/shared';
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
    assert.deepEqual(reviewContext, { baseSha: d1, changedPaths: { paths: ['b.txt'], total: 1 } });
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
