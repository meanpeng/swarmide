// Turn checkpoints: capture, seat rollback and fork. Task rollback and restore safety live in checkpoint-*.test.ts.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import type { AssignmentId } from '@swarmide/shared';
import { checkpointRef } from '../src/worktree/checkpoints';
import { gitExec } from '../src/worktree/git';
import { createCheckpointTask, fixture, get, git, marker, put, sendLead, until } from './helpers/checkpoint';

test('turn start and end store staged and working trees under hidden refs without changing branch or index', async (t) => {
  const { kernel, taskId, wt, seat, repo, send, finish, checkMain } = await fixture(t);
  const head = await git(wt.path, 'rev-parse', 'HEAD');
  await put(wt.path, 'tracked.txt', 'staged before');
  await git(wt.path, 'add', 'tracked.txt');
  await put(wt.path, 'tracked.txt', 'unstaged before');
  await fs.unlink(path.join(wt.path, 'deleted.txt'));
  await put(wt.path, 'note with space.txt', 'new staged file');
  await git(wt.path, 'add', 'note with space.txt');
  await put(wt.path, 'ignored.txt', 'ignored placeholder');
  await fs.appendFile(path.join(repo, '.git', 'info', 'exclude'), '\nlocal-exclude\n');
  await put(wt.path, 'local-exclude', 'excluded by Git');
  await put(wt.path, 'ordinary-new.txt', 'new unstaged source file');
  await put(wt.path, '.env.local', 'synthetic local config placeholder');
  await put(wt.path, 'tls-private.key', 'synthetic fixture, not a real credential');
  const untrackedBlob = (await git(wt.path, 'hash-object', 'tls-private.key')).trim();
  await git(wt.path, 'update-index', '--split-index');
  const seatIndex = (await git(wt.path, 'rev-parse', '--path-format=absolute', '--git-path', 'index')).trimEnd();
  const realIndex = await fs.readFile(seatIndex);
  const mainIndex = await fs.readFile(path.join(repo, '.git', 'index'));
  const { handle } = await send('first turn');
  await put(wt.path, 'tracked.txt', 'unstaged after');
  await put(wt.path, 'note with space.txt', 'working copy after');
  const event = await finish(handle); // Empty turns also get a timeline entry.
  const target = { taskId, turnSeq: event.seq };
  const got = await kernel.rpc.call('checkpoint/get', target);
  assert.match(got.stateToken ?? '', /^cp_[0-9a-f]{32}$/);
  const { stateToken: _st, ...gotRest } = got;
  assert.deepEqual(gotRest, { ...target, seatId: seat.id, scope: 'seat', before: true, after: true });
  const before = checkpointRef(taskId, seat.id, marker(event)!.key, 'before');
  const after = checkpointRef(taskId, seat.id, marker(event)!.key, 'after');
  assert.equal(await git(repo, 'show', `${before}^2:tracked.txt`), 'staged before');
  assert.equal(await git(repo, 'show', `${before}:tracked.txt`), 'unstaged before');
  assert.equal(await git(repo, 'show', `${after}:note with space.txt`), 'working copy after');
  for (const ref of [before, after]) {
    const files = await git(repo, 'ls-tree', '-r', '--name-only', ref);
    assert.doesNotMatch(files, /ignored\.txt|local-exclude|ordinary-new\.txt|\.env\.local|tls-private\.key/);
  }
  assert.deepEqual(await fs.readFile(seatIndex), realIndex);
  assert.deepEqual(await fs.readFile(path.join(repo, '.git', 'index')), mainIndex);
  assert.notEqual((await gitExec(repo, ['cat-file', '-e', untrackedBlob])).code, 0);
  assert.equal(await git(wt.path, 'rev-parse', 'HEAD'), head);
  assert.equal(await git(wt.path, 'show', ':tracked.txt'), 'staged before');
  await checkMain();
});

test('both rollback modes restart the selected seat from earlier context; restoring also rewinds files and index', async (t) => {
  const { kernel, taskId, wt, seat, repo, send, finish, adapters, checkMain } = await fixture(t);
  const older = await send('earlier prompt');
  await finish(older.handle, 'earlier reply');
  const head = await git(wt.path, 'rev-parse', 'HEAD');
  await put(wt.path, 'tracked.txt', 'staged original');
  await git(wt.path, 'add', 'tracked.txt');
  await put(wt.path, 'tracked.txt', 'working original');
  await put(wt.path, 'local before.txt', 'before');
  await git(wt.path, 'add', 'local before.txt');
  const selected = await send('prompt to rewind');
  await put(wt.path, 'tracked.txt', 'later commit');
  await git(wt.path, 'add', 'tracked.txt');
  await git(wt.path, 'rm', '-f', '--', 'local before.txt');
  await git(wt.path, 'commit', '-m', 'later committed state');
  await put(wt.path, 'new local.txt', 'new local');
  await put(wt.path, 'new staged.txt', 'new staged');
  await git(wt.path, 'add', 'new staged.txt');
  await put(wt.path, 'ignored.txt', 'keep ignored');
  const event = await finish(selected.handle, 'reply to rewind');
  const target = { taskId, turnSeq: event.seq, confirmed: true as const };
  const laterHead = await git(wt.path, 'rev-parse', 'HEAD');
  const laterStatus = await git(wt.path, 'status', '--porcelain');
  await assert.rejects(kernel.rpc.call('checkpoint/rollback', { ...target, confirmed: false as true, mode: 'restore_files' }), /确认/);
  await kernel.rpc.call('checkpoint/rollback', { ...target, mode: 'keep_changes' });
  assert.equal(await git(wt.path, 'rev-parse', 'HEAD'), laterHead);
  assert.equal(await git(wt.path, 'status', '--porcelain'), laterStatus);
  assert.equal(await get(wt.path, 'new local.txt'), 'new local');

  const continuation = await send('alternative prompt');
  assert.equal(adapters.codex.opened.at(-1)?.opts.resumeNativeId, null);
  assert.match(continuation.input.text, /earlier prompt[\s\S]*earlier reply/);
  assert.doesNotMatch(continuation.input.text, /prompt to rewind|reply to rewind/);
  await assert.rejects(kernel.rpc.call('checkpoint/rollback', { ...target, mode: 'restore_files' }), /等待/);
  await finish(continuation.handle, 'alternative reply');

  // A file ignored after the checkpoint must not be silently overwritten.
  await put(wt.path, '.gitignore', 'ignored.txt\nlocal before.txt\n');
  await put(wt.path, 'local before.txt', 'ignored local collision');
  await assert.rejects(kernel.rpc.call('checkpoint/rollback', { ...target, mode: 'restore_files' }), /本地文件冲突/);
  assert.equal(await get(wt.path, 'local before.txt'), 'ignored local collision');
  assert.equal(await git(wt.path, 'rev-parse', 'HEAD'), laterHead);
  await fs.unlink(path.join(wt.path, 'local before.txt'));
  // An untracked directory where the checkpoint restores a file is also a collision.
  await fs.mkdir(path.join(wt.path, 'local before.txt'));
  await put(wt.path, 'local before.txt/inner.txt', 'untracked directory content');
  await assert.rejects(kernel.rpc.call('checkpoint/rollback', { ...target, mode: 'restore_files' }), /本地文件冲突/);
  assert.equal(await get(wt.path, 'local before.txt/inner.txt'), 'untracked directory content');
  await fs.rm(path.join(wt.path, 'local before.txt'), { recursive: true });
  const { receiptSeq } = await kernel.rpc.call('checkpoint/rollback', { ...target, mode: 'restore_files' });
  assert.equal(await git(wt.path, 'rev-parse', 'HEAD'), head);
  assert.equal(await git(wt.path, 'show', ':tracked.txt'), 'staged original');
  assert.equal(await get(wt.path, 'tracked.txt'), 'working original');
  assert.equal(await get(wt.path, 'local before.txt'), 'before');
  assert.equal(await get(wt.path, 'new local.txt'), 'new local');
  await assert.rejects(get(wt.path, 'new staged.txt'), { code: 'ENOENT' });
  assert.equal(await get(wt.path, 'ignored.txt'), 'keep ignored');
  const recovery = (kernel.store.board.getEvent(taskId, receiptSeq)?.payload as { recoveryRef: string }).recoveryRef;
  assert.equal(await git(repo, 'show', `${recovery}:tracked.txt`), 'later commit');
  assert.equal(await git(repo, 'show', `${recovery}^2:new staged.txt`), 'new staged');
  assert.notEqual((await gitExec(repo, ['show', `${recovery}:new local.txt`])).code, 0);
  assert.equal(kernel.store.tasks.getSeat(taskId, seat.id)?.currentSessionId, null);
  await checkMain();
});

test('forking either checkpoint creates a new isolated task with historical files and context', async (t) => {
  const { kernel, taskId, wt, send, finish, adapters, checkMain } = await fixture(t);
  await put(wt.path, 'tracked.txt', 'fork before');
  const { handle } = await send('source prompt');
  await put(wt.path, 'tracked.txt', 'fork after');
  await put(wt.path, 'new.txt', 'added in turn');
  await git(wt.path, 'add', 'new.txt');
  await put(wt.path, 'tls-private.key', 'synthetic local fixture');
  const event = await finish(handle, 'source reply');
  await put(wt.path, 'tracked.txt', 'source later');
  const target = { taskId, turnSeq: event.seq };
  const before = await kernel.rpc.call('checkpoint/fork', { ...target, phase: 'before' });
  const after = await kernel.rpc.call('checkpoint/fork', { ...target, phase: 'after' });
  const beforeWt = before.worktrees[0]!;
  const afterWt = after.worktrees[0]!;
  assert.notEqual(before.task.id, taskId);
  assert.notEqual(beforeWt.path, afterWt.path);
  assert.equal(await get(beforeWt.path, 'tracked.txt'), 'fork before');
  assert.equal(await get(afterWt.path, 'tracked.txt'), 'fork after');
  assert.equal(await get(afterWt.path, 'new.txt'), 'added in turn');
  await assert.rejects(get(afterWt.path, 'tls-private.key'), { code: 'ENOENT' });
  assert.equal(await get(wt.path, 'tracked.txt'), 'source later');
  const inheritedWriter = after.seats.find((s) => s.role === 'member')!;
  const writerWt = await kernel.worktrees.createSeatWorktree(after.task.id, inheritedWriter);
  assert.equal(await get(writerWt!.path, 'tracked.txt'), 'fork after');

  const sent = await sendLead(kernel, adapters['claude-code'], after.task.id, 'fork-input', 'follow-up', 'fork lead turn');
  assert.equal(adapters['claude-code'].opened.find((entry) => entry.handle.sessionId === sent.handle.sessionId)?.opts.cwd, afterWt.path);
  assert.match(sent.input.text, /source prompt[\s\S]*source reply/);
  await put(afterWt.path, 'fork-follow-up.txt', 'lead change');
  const done = (await kernel.orchestrator.handleMcpTool(
    { taskId: after.task.id, seatId: after.task.leadSeatId, role: 'lead' },
    'report_done',
    { summary: 'finish fork edit' },
  )) as { committedSha: string | null };
  assert.ok(done.committedSha);
  assert.equal(await git(afterWt.path, 'show', 'HEAD:fork-follow-up.txt'), 'lead change');
  adapters['claude-code'].finish(sent.handle);
  const leadCheckpoint = await until(
    () => kernel.store.board.page(after.task.id, undefined, 10).find((e) => marker(e)),
    'fork lead checkpoint',
  );

  await put(writerWt!.path, 'accepted.txt', 'accepted member delivery');
  const delivery = await kernel.worktrees.commitSeatWork(after.task.id, inheritedWriter, 'member delivery');
  assert.ok(delivery?.committed);
  const now = Date.now();
  const deliveryId = 'asg_forkDelivery' as AssignmentId;
  kernel.store.workflow.insertAssignment({
    title: '测试交付',
    id: deliveryId,
    taskId: after.task.id,
    seatId: inheritedWriter.id,
    brief: 'member delivery',
    state: 'accepted',
    reviewRound: 1,
    checkerSeatIds: [after.task.leadSeatId],
    deliverySha: delivery.sha,
    createdAt: now,
    updatedAt: now,
  });
  const integrated = await kernel.worktrees.integrateSeatBranch(after.task.id, inheritedWriter.id, { sha: delivery.sha, validate() {} });
  const rollback = { taskId: after.task.id, turnSeq: leadCheckpoint.seq, confirmed: true as const };
  await kernel.rpc.call('checkpoint/rollback', { ...rollback, mode: 'keep_changes' });
  const preview = await kernel.rpc.call('merge/preview', { taskId: after.task.id });
  assert.equal(preview.candidateSha, integrated.integrationHead);
  assert.equal(kernel.store.runtime.worktree(after.task.id, inheritedWriter.id)?.state, 'merged');
  assert.equal(kernel.store.workflow.getAssignment(after.task.id, deliveryId)?.state, 'accepted');
  assert.equal(await get(afterWt.path, 'accepted.txt'), 'accepted member delivery');
  await kernel.rpc.call('checkpoint/rollback', { ...rollback, mode: 'restore_files' });
  await assert.rejects(get(afterWt.path, 'accepted.txt'), { code: 'ENOENT' });
  assert.equal(kernel.store.workflow.getAssignment(after.task.id, deliveryId)?.state, 'cancelled');
  await checkMain();
});

test('normal lead checkpoints pin repository HEAD before integration exists and fork with lead history', async (t) => {
  const { kernel, repo, adapters, checkMain } = await fixture(t);
  const create = await createCheckpointTask(kernel, 'Fresh task', repo);
  const lead = adapters['claude-code'];
  const taskId = create.task.id;
  const baseline = (await git(repo, 'rev-parse', 'HEAD')).trim();
  const sent = await sendLead(kernel, lead, taskId, 'lead-source', 'historical lead prompt', 'ordinary lead');
  assert.equal(lead.opened.at(-1)?.opts.cwd, repo);
  assert.equal(kernel.store.runtime.worktree(taskId, null), null);
  lead.text(sent.handle, 'historical lead answer');
  lead.finish(sent.handle);
  const event = await until(
    () => kernel.store.board.page(taskId, undefined, 10).find((e) => marker(e)?.scope === 'task'),
    'ordinary lead checkpoint',
  );
  const params = { taskId, turnSeq: event.seq };
  const info = await kernel.rpc.call('checkpoint/get', params);
  assert.equal(info.before, true);
  assert.equal(info.after, true);
  assert.equal(info.scope, 'task');
  assert.equal(info.rollbackImpact?.restoreIntegration, false);

  await put(repo, 'new-head.txt', 'from a newer primary HEAD');
  await git(repo, 'add', 'new-head.txt');
  await git(repo, 'commit', '--only', 'new-head.txt', '-m', 'advance only HEAD');
  const integration = await kernel.worktrees.ensureIntegration(taskId);
  assert.ok(integration);
  assert.equal(await get(integration.path, 'new-head.txt'), 'from a newer primary HEAD');
  await kernel.rpc.call('checkpoint/rollback', { ...params, mode: 'restore_files', confirmed: true });
  assert.equal((await git(integration.path, 'rev-parse', 'HEAD')).trim(), baseline);
  assert.equal(await get(repo, 'new-head.txt'), 'from a newer primary HEAD');

  const fork = await kernel.rpc.call('checkpoint/fork', { ...params, phase: 'after' });
  assert.equal(fork.worktrees[0]?.baseSha, baseline);
  await assert.rejects(get(fork.worktrees[0]!.path, 'new-head.txt'), { code: 'ENOENT' });
  assert.equal(await get(fork.worktrees[0]!.path, 'tracked.txt'), 'initial');
  const continuation = await sendLead(kernel, lead, fork.task.id, 'lead-fork', 'fork continuation', 'fork lead');
  assert.match(continuation.input.text, /historical lead prompt[\s\S]*historical lead answer/);
  lead.finish(continuation.handle);
  const forkEvent = await until(
    () => kernel.store.board.page(fork.task.id, undefined, 10).find((e) => marker(e)?.scope === 'task'),
    'fork lead checkpoint',
  );
  assert.equal(marker(forkEvent)?.before, true);
  assert.equal(marker(forkEvent)?.after, true);
  await checkMain();
});
