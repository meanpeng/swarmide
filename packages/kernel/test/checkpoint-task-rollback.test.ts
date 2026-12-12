// Task-level rollback across worktrees and roster, and checkpoint gating after merge.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { test } from 'node:test';
import type { AssignmentId, BoardSeq } from '@swarmide/shared';
import { KernelError } from '../src/errors';
import { isToolAllowedForRole } from '../src/mcp/tools';
import { hireSeats } from './helpers/flow';
import { fixture, get, git, marker, put, sendLead, until } from './helpers/checkpoint';

test('task rollback rewinds managed worktrees, stops live turns, dismisses later hires and relays retained seats', async (t) => {
  const { kernel, taskId, leadId, wt, seat, repo, adapters, send, finish, checkMain } = await fixture(t);
  const lead = adapters['claude-code'];
  const integration = kernel.store.runtime.worktree(taskId, null)!;
  const earlier = await send('retained member prompt');
  await finish(earlier.handle, 'retained member reply');
  await put(integration.path, 'tracked.txt', 'integration checkpoint');
  await put(wt.path, 'tracked.txt', 'member checkpoint');
  const selected = await sendLead(kernel, lead, taskId, 'selected-lead', 'lead prompt to rewind', 'selected lead');
  lead.text(selected.handle, 'lead reply to rewind');
  lead.finish(selected.handle);
  const event = await until(
    () => kernel.store.board.page(taskId, undefined, 20).find((e) => e.body === 'lead reply to rewind'),
    'selected task checkpoint',
  );

  await put(integration.path, 'tracked.txt', 'integration later');
  await put(wt.path, 'tracked.txt', 'member later');
  const running = await send('running member after checkpoint');
  adapters.codex.holdSteers = true;
  await kernel.rpc.call('composer/send', {
    taskId,
    clientMessageId: 'steer-later',
    text: 'obsolete steer',
    mentions: [],
    focusSeatId: seat.id,
    followUpMode: 'steer',
  });
  const lateSteer = await until(() => adapters.codex.heldSteers[0], 'in-flight steer');
  const [newSeat] = await hireSeats(kernel.orchestrator, taskId, leadId, [
    { handle: 'later-writer', access: 'write', backend: 'antigravity', modelId: 'test' },
  ]);
  assert.ok(newSeat?.worktree);
  const newWorktree = newSeat.worktree;
  await put(newWorktree.path, 'tracked.txt', 'new member later');
  const runningLead = await until(() => lead.sent.at(2), 'live staffing turn');
  await kernel.rpc.call('composer/send', {
    taskId,
    clientMessageId: 'new-member',
    text: 'new member turn',
    mentions: [],
    focusSeatId: newSeat.id,
  });
  const runningNew = await until(() => adapters.antigravity.sent[0], 'new seat turn');
  const gate = (await kernel.orchestrator.handleMcpTool({ taskId, seatId: seat.id, role: 'member' }, 'ask_user', {
    questions: [{ question: 'post-checkpoint decision' }],
  })) as { gateSeq: BoardSeq };
  const assignmentId = 'asg_later' as AssignmentId;
  kernel.store.workflow.insertAssignment({
    title: '测试交付',
    id: assignmentId,
    taskId,
    seatId: seat.id,
    state: 'in_review',
    brief: 'later assignment',
    reviewRound: 1,
    checkerSeatIds: [leadId],
    deliverySha: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  await kernel.rpc.call('composer/send', {
    taskId,
    clientMessageId: 'queued-later',
    text: 'obsolete queue',
    mentions: [],
    focusSeatId: seat.id,
    followUpMode: 'queue',
  });
  assert.equal(kernel.store.board.listQueued(taskId).length, 1);
  const plan = [{ content: '回退后应清除', status: 'in_progress' as const }];
  kernel.orchestrator.seatPlans.onPlanEvent(taskId, leadId, plan);
  kernel.orchestrator.seatPlans.onPlanEvent(taskId, seat.id, plan);
  assert.equal(kernel.orchestrator.getTaskSnapshot(taskId).seatPlans.length, 2);

  const target = { taskId, turnSeq: event.seq };
  const { rollbackImpact } = await kernel.rpc.call('checkpoint/get', target);
  assert.deepEqual(rollbackImpact, {
    restoreIntegration: true,
    leadUsesProjectDir: true,
    mergedIntoTarget: false,
    restoreBlockedReason: null,
    restoreMembers: [{ id: seat.id, handle: seat.handle }],
    dismissMembers: [{ id: newSeat.id, handle: newSeat.handle }],
  });
  const { receiptSeq } = await kernel.rpc.call('checkpoint/rollback', { ...target, mode: 'restore_files', confirmed: true });
  lateSteer.resolve();

  assert.equal(lead.isTurnActive(runningLead.handle), false);
  assert.equal(adapters.codex.isTurnActive(running.handle), false);
  assert.equal(adapters.antigravity.isTurnActive(runningNew.handle), false);
  assert.deepEqual(kernel.orchestrator.getTaskSnapshot(taskId).activeTurns, []);
  assert.deepEqual(kernel.store.seatPlans.list(taskId), []);
  assert.deepEqual(kernel.orchestrator.getTaskSnapshot(taskId).seatPlans, []);
  assert.equal(await get(integration.path, 'tracked.txt'), 'integration checkpoint');
  assert.equal(await get(wt.path, 'tracked.txt'), 'member checkpoint');
  assert.equal(kernel.store.tasks.getSeat(taskId, newSeat.id)?.lifecycle, 'dismissed');
  assert.equal(kernel.store.tasks.getSeat(taskId, newSeat.id)?.currentSessionId, null);
  assert.equal(kernel.store.runtime.getSession(runningNew.handle.sessionId)?.nativeId, null);
  await assert.rejects(fs.access(newWorktree.path), { code: 'ENOENT' });
  assert.equal(kernel.store.board.listQueued(taskId).length, 0);
  assert.equal(
    kernel.store.gates.pendingGates(taskId, ['ask_user']).some((e) => e.seq === gate.gateSeq),
    false,
  );
  assert.equal(kernel.store.workflow.getAssignment(taskId, assignmentId)?.state, 'cancelled');
  for (const id of [leadId, seat.id]) {
    assert.equal(kernel.store.board.lastCheckpointRollback(taskId, id, receiptSeq + 1)?.seq, receiptSeq);
    assert.ok(kernel.store.runtime.sessionsOfSeat(taskId, id).every((session) => session.nativeId === null));
  }
  const receipt = kernel.store.board.getEvent(taskId, receiptSeq)?.payload as {
    recoveryRefs: Array<{ seatId: typeof seat.id | null; ref: string }>;
  };
  for (const [id, value] of [
    [null, 'integration later'],
    [seat.id, 'member later'],
    [newSeat.id, 'new member later'],
  ] as const) {
    const ref = receipt.recoveryRefs.find((item) => item.seatId === id)?.ref;
    assert.equal(await git(repo, 'show', `${ref}:tracked.txt`), value);
  }

  const memberContinuation = await send('continued member');
  assert.match(memberContinuation.input.text, /retained member prompt[\s\S]*retained member reply/);
  assert.doesNotMatch(memberContinuation.input.text, /running member after checkpoint|obsolete queue|obsolete steer/);
  assert.equal(adapters.codex.opened.at(-1)?.opts.resumeNativeId, null);
  await finish(memberContinuation.handle);
  const leadContinuation = await sendLead(kernel, lead, taskId, 'lead-continue', 'continued lead', 'continued lead');
  assert.doesNotMatch(leadContinuation.input.text, /lead prompt to rewind|lead reply to rewind|post-checkpoint decision/);
  assert.equal(lead.opened.at(-1)?.opts.resumeNativeId, null);
  lead.finish(leadContinuation.handle);
  await checkMain();
});

test('task rollback preserves roster copies from another task and dismisses only its own later hires', async (t) => {
  const { kernel, taskId, leadId, repo, adapters, checkMain } = await fixture(t);
  const lead = adapters['claude-code'];
  const selected = kernel.store.board.page(taskId, undefined, 10).find((e) => marker(e)?.scope === 'task')!;
  const other = await kernel.rpc.call('task/create', {
    title: 'Other live task',
    projectDir: repo,
    lead: { backend: 'antigravity', modelId: 'test', effort: null },
    permission: 'auto_edit',
  });
  const otherId = other.task.id;
  const [external] = await hireSeats(kernel.orchestrator, otherId, other.task.leadSeatId, [
    { handle: 'external-hire', access: 'read', backend: 'codex', modelId: 'test' },
  ]);
  const externalCopy = kernel.store.tasks.seatByHandle(taskId, external!.handle)!;
  assert.equal(externalCopy.memberId, external!.memberId);
  const [local] = await hireSeats(kernel.orchestrator, taskId, leadId, [
    { handle: 'local-hire', access: 'write', backend: 'codex', modelId: 'test' },
  ]);
  assert.ok(local?.worktree);
  const localCopy = kernel.store.tasks.seatByHandle(otherId, local.handle)!;
  await put(local.worktree.path, 'tracked.txt', 'local hire work to recover');
  const target = { taskId, turnSeq: selected.seq, confirmed: true as const };
  const info = await kernel.rpc.call('checkpoint/get', target);
  assert.deepEqual(info.rollbackImpact?.dismissMembers, [{ id: local.id, handle: local.handle }]);

  const removal = t.mock.method(kernel.worktrees, 'removeSeatWorktree', async () => {
    throw new Error('worktree cleanup unavailable');
  });
  const partial = await kernel.rpc.call('checkpoint/rollback', { ...target, mode: 'keep_changes' });
  assert.deepEqual(
    (kernel.store.board.getEvent(taskId, partial.receiptSeq)?.payload as { dismissalFailures: string[] }).dismissalFailures,
    [local.id],
  );
  assert.equal(kernel.store.board.lastCheckpointRollback(taskId, leadId, partial.receiptSeq + 1)?.seq, partial.receiptSeq);
  assert.ok(kernel.store.runtime.sessionsOfSeat(taskId, leadId).every((session) => session.nativeId === null));
  assert.equal(kernel.store.tasks.getSeat(taskId, local.id)?.lifecycle, 'active');
  removal.mock.restore();

  const { receiptSeq } = await kernel.rpc.call('checkpoint/rollback', { ...target, mode: 'keep_changes' });
  const receipt = kernel.store.board.getEvent(taskId, receiptSeq)?.payload as { recoveryRefs: Array<{ seatId: string; ref: string }> };
  const ref = receipt.recoveryRefs.find((item) => item.seatId === local.id)?.ref;
  assert.ok(ref);
  assert.equal(await git(repo, 'show', `${ref}:tracked.txt`), 'local hire work to recover');
  assert.equal(kernel.store.tasks.getSeat(taskId, local.id)?.lifecycle, 'dismissed');
  await assert.rejects(fs.access(local.worktree.path), { code: 'ENOENT' });

  await kernel.rpc.call('checkpoint/rollback', { ...target, mode: 'restore_files' });
  assert.equal(kernel.store.tasks.getSeat(taskId, externalCopy.id)?.lifecycle, 'active');
  assert.equal(kernel.store.tasks.getSeat(otherId, external!.id)?.lifecycle, 'active');
  assert.equal(kernel.store.tasks.getSeat(otherId, localCopy.id)?.lifecycle, 'active');
  const workspaceRoster = kernel.store.tasks.workspaceMembers(repo);
  assert.equal(workspaceRoster.find((entry) => entry.handle === external!.handle)?.id, external!.memberId);
  assert.equal(
    workspaceRoster.some((entry) => entry.handle === local.handle),
    false,
  );
  assert.ok(kernel.store.board.lastCheckpointRollback(taskId, externalCopy.id, Number.MAX_SAFE_INTEGER));
  assert.equal(kernel.store.board.lastCheckpointRollback(otherId, external!.id, Number.MAX_SAFE_INTEGER), null);
  assert.equal(lead.opened.at(-1)?.opts.cwd, repo);
  await checkMain();
});

test('restore_files is blocked after merge/apply while keep_changes and historical forks remain available', async (t) => {
  const { kernel, taskId, leadId, repo, adapters, checkMain } = await fixture(t);
  const lead = adapters['claude-code'];
  const selected = await until(
    () => kernel.store.board.page(taskId, undefined, 10).find((e) => marker(e)?.scope === 'task'),
    'lead checkpoint',
  );
  const integration = kernel.store.runtime.worktree(taskId, null)!;
  await put(integration.path, 'merged-file.txt', 'integrated on target');
  await git(integration.path, 'add', 'merged-file.txt');
  await git(integration.path, 'commit', '-m', 'integration candidate');
  const preview = await kernel.rpc.call('merge/preview', { taskId });
  assert.equal(
    (
      await kernel.rpc.call('merge/apply', {
        taskId,
        expectedTargetHead: preview.targetHead,
        expectedCandidateSha: preview.candidateSha,
      })
    ).status,
    'merged',
  );
  const target = { taskId, turnSeq: selected.seq };
  assert.equal((await kernel.rpc.call('checkpoint/get', target)).rollbackImpact?.mergedIntoTarget, true);
  await assert.rejects(kernel.rpc.call('checkpoint/rollback', { ...target, mode: 'restore_files', confirmed: true }), /已合入目标分支/);
  await kernel.rpc.call('checkpoint/rollback', { ...target, mode: 'keep_changes', confirmed: true });
  assert.equal(await get(repo, 'merged-file.txt'), 'integrated on target');
  assert.equal(kernel.store.tasks.getSeat(taskId, leadId)?.currentSessionId, null);
  assert.equal((await kernel.rpc.call('checkpoint/get', target)).rollbackImpact?.mergedIntoTarget, true);
  const fork = await kernel.rpc.call('checkpoint/fork', { ...target, phase: 'before' });
  await assert.rejects(get(fork.worktrees[0]!.path, 'merged-file.txt'), { code: 'ENOENT' });
  const next = await sendLead(kernel, lead, taskId, 'continue-merged', 'continue after merge', 'lead after merge');
  assert.match(next.input.text, /会话已从历史检查点回退/);
  lead.finish(next.handle);
  await checkMain();
});

test('desktop checkpoint RPC can target an individual member', async (t) => {
  const { kernel, taskId, leadId, seat, wt, send, finish, checkMain } = await fixture(t);
  const member = { taskId, seatId: seat.id, role: 'member' as const };
  await put(wt.path, 'tracked.txt', 'member before');
  const turn = await send('member source');
  await put(wt.path, 'tracked.txt', 'member after');
  const event = await finish(turn.handle, 'member answer');
  for (const tool of ['rollback_seat', 'fork_seat']) {
    assert.equal(isToolAllowedForRole(tool, 'lead'), false);
    await assert.rejects(kernel.orchestrator.handleMcpTool(member, tool, {}), /unknown MCP tool/);
  }
  const fork = await kernel.rpc.call('checkpoint/fork', { taskId, turnSeq: event.seq, phase: 'after' });
  assert.equal(await get(fork.worktrees[0]!.path, 'tracked.txt'), 'member after');
  await kernel.rpc.call('checkpoint/rollback', { taskId, turnSeq: event.seq, mode: 'restore_files', confirmed: true });
  assert.equal(await get(wt.path, 'tracked.txt'), 'member before');
  assert.equal(kernel.store.board.lastCheckpointRollback(taskId, leadId, Number.MAX_SAFE_INTEGER), null);
  await checkMain();
});

test('a task rollback in flight rejects a second rollback of the same task and any seat rollback', async (t) => {
  const { kernel, taskId, seat, send, finish, checkMain } = await fixture(t);
  const selected = kernel.store.board.page(taskId, undefined, 10).find((e) => marker(e)?.scope === 'task')!;
  const seatEvent = await finish((await send('member turn')).handle, 'member answer');
  assert.equal(marker(seatEvent)?.scope, 'seat');
  const taskTarget = { taskId, turnSeq: selected.seq, mode: 'keep_changes' as const, confirmed: true as const };
  // `rollbackTurn` checks and marks the task as rewinding in the same synchronous step, so no second call slips in.
  const rollback = (params: Parameters<typeof kernel.orchestrator.rollbackTurn>[0]) => {
    try {
      return Promise.resolve(kernel.orchestrator.rollbackTurn(params));
    } catch (err) {
      return Promise.reject(err);
    }
  };
  const first = rollback(taskTarget);
  const second = rollback(taskTarget);
  const seatRollback = rollback({ taskId, turnSeq: seatEvent.seq, mode: 'keep_changes', confirmed: true });
  const rewinding = (err: unknown) => err instanceof KernelError && err.code === 'conflict' && /正在回退/.test(err.message);
  await assert.rejects(second, rewinding);
  await assert.rejects(seatRollback, rewinding);
  assert.ok((await first).receiptSeq);
  assert.equal(kernel.store.tasks.getSeat(taskId, seat.id)?.lifecycle, 'active');
  await checkMain();
});
