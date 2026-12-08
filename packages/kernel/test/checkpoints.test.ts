import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import type { AbsPath, AssignmentId, BoardRecord, BoardSeq, CreatedTaskSnapshot, TaskId } from '@swarmide/shared';
import type { StoredTurnMessage } from '../src/util/turn-message';
import { createKernel } from '../src/kernel';
import { isToolAllowedForRole } from '../src/mcp/tools';
import { sha256 } from '../src/util/ids';
import { checkpointRef } from '../src/worktree/checkpoints';
import { gitExec, gitOrThrow } from '../src/worktree/git';
import { type FlowAdapter, hireSeats, makeFakeAdapters } from './helpers/flow';

const git = (dir: string, ...args: string[]) => gitOrThrow(dir, args);
const put = (dir: string, name: string, value: string) => fs.writeFile(path.join(dir, name), value);
const get = (dir: string, name: string) => fs.readFile(path.join(dir, name), 'utf8');
const marker = (event: BoardRecord) => (event.payload as StoredTurnMessage | null)?.checkpoint;

async function until<T>(probe: () => T | undefined, label: string): Promise<T> {
  const end = Date.now() + 12000;
  while (Date.now() < end) {
    const value = probe();
    if (value) return value;
    await delay(15);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function sendLead(
  kernel: Awaited<ReturnType<typeof createKernel>>,
  adapter: FlowAdapter,
  taskId: TaskId,
  clientMessageId: string,
  text: string,
  label: string,
) {
  await kernel.rpc.call('composer/send', { taskId, clientMessageId, text, mentions: [], focusSeatId: null });
  return until(() => adapter.sent.find((entry) => entry.input.text.includes(text)), label);
}

function createCheckpointTask(kernel: Awaited<ReturnType<typeof createKernel>>, title: string, projectDir: string) {
  return kernel.rpc.call('task/create', {
    title, projectDir, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'auto_edit',
  });
}

async function fixture(t: TestContext, persistent = false) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'swarmide-turn-checkpoint-test-'));
  const repo = path.join(root, 'repo');
  await fs.mkdir(repo);
  await git(repo, 'init', '-b', 'main');
  await git(repo, 'config', 'user.name', 'Test');
  await git(repo, 'config', 'user.email', 'test@example.invalid');
  await put(repo, '.gitignore', 'ignored.txt\n');
  await put(repo, 'tracked.txt', 'initial');
  await put(repo, 'deleted.txt', 'initial');
  await git(repo, 'add', '.');
  await git(repo, 'commit', '-m', 'initial');
  await put(repo, 'tracked.txt', 'main unsaved');
  await git(repo, 'add', 'tracked.txt');
  await put(repo, 'tracked.txt', 'main unstaged');
  await put(repo, 'main-only.txt', 'main local file');

  const adapters = makeFakeAdapters(false);
  const open = (engines = makeFakeAdapters(false)) => createKernel({
    dataDir: root, dbPath: persistent ? path.join(root, 'kernel.sqlite') : ':memory:',
    startMcp: false, sweepOrphans: false, worktreeRoot: path.join(root, 'wt'),
    adapters: engines, worktree: { cloneDepDirs: [] },
  });
  const kernel = await open(adapters);
  t.after(async () => {
    await kernel.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const task = await createCheckpointTask(kernel, 'Checkpoint test', repo);
  const taskId = task.task.id;
  const [seat] = await hireSeats(kernel.orchestrator, taskId, task.task.leadSeatId, [
    { handle: 'writer', access: 'write', backend: 'codex', modelId: 'codex' },
  ]);
  const sourceLead = await until(() => adapters['claude-code'].sent[0], 'staffing acknowledgement');
  adapters['claude-code'].finish(sourceLead.handle);
  await until(() => kernel.store.board.page(taskId, undefined, 10).find((e) => marker(e)?.scope === 'task'), 'staffing checkpoint');
  const wt = seat?.worktree;
  assert.ok(wt);
  const send = async (message: string) => {
    const expected = adapters.codex.sent.length;
    await kernel.rpc.call('composer/send', { taskId, clientMessageId: message, text: message, mentions: [], focusSeatId: seat.id });
    return until(() => adapters.codex.sent[expected], message);
  };
  const finish = (handle: Parameters<typeof adapters.codex.finish>[0], body?: string) => {
    const observed = kernel.store.board.headSeq(taskId) ?? 0;
    if (body) adapters.codex.text(handle, body);
    adapters.codex.finish(handle);
    return until(() => kernel.store.board.eventsAfter(taskId, observed).find((event) => marker(event)?.scope === 'seat'), 'checkpoint row');
  };
  const checkMain = async () => {
    assert.equal(await git(repo, 'show', ':tracked.txt'), 'main unsaved');
    assert.equal(await get(repo, 'tracked.txt'), 'main unstaged');
    assert.equal(await get(repo, 'main-only.txt'), 'main local file');
    assert.equal((await git(repo, 'branch', '--show-current')).trim(), 'main');
  };
  return { kernel, open, taskId, leadId: task.task.leadSeatId, repo, wt, seat, adapters, send, finish, checkMain };
}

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
  const done = await kernel.orchestrator.handleMcpTool(
    { taskId: after.task.id, seatId: after.task.leadSeatId, role: 'lead' },
    'report_done', { summary: 'finish fork edit' },
  ) as { committedSha: string | null };
  assert.ok(done.committedSha);
  assert.equal(await git(afterWt.path, 'show', 'HEAD:fork-follow-up.txt'), 'lead change');
  adapters['claude-code'].finish(sent.handle);
  const leadCheckpoint = await until(() => kernel.store.board.page(after.task.id, undefined, 10).find((e) => marker(e)), 'fork lead checkpoint');

  await put(writerWt!.path, 'accepted.txt', 'accepted member delivery');
  const delivery = await kernel.worktrees.commitSeatWork(after.task.id, inheritedWriter, 'member delivery');
  assert.ok(delivery?.committed);
  const now = Date.now();
  const deliveryId = 'asg_forkDelivery' as AssignmentId;
  kernel.store.workflow.insertAssignment({ title: '测试交付',
    id: deliveryId, taskId: after.task.id, seatId: inheritedWriter.id, brief: 'member delivery',
    state: 'accepted', reviewRound: 1, checkerSeatIds: [after.task.leadSeatId], deliverySha: delivery.sha,
    createdAt: now, updatedAt: now,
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
  const event = await until(() => kernel.store.board.page(taskId, undefined, 10).find((e) => marker(e)?.scope === 'task'), 'ordinary lead checkpoint');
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
  const forkEvent = await until(() => kernel.store.board.page(fork.task.id, undefined, 10).find((e) => marker(e)?.scope === 'task'), 'fork lead checkpoint');
  assert.equal(marker(forkEvent)?.before, true);
  assert.equal(marker(forkEvent)?.after, true);
  await checkMain();
});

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
  const event = await until(() => kernel.store.board.page(taskId, undefined, 20).find((e) => e.body === 'lead reply to rewind'), 'selected task checkpoint');

  await put(integration.path, 'tracked.txt', 'integration later');
  await put(wt.path, 'tracked.txt', 'member later');
  const running = await send('running member after checkpoint');
  adapters.codex.holdSteers = true;
  await kernel.rpc.call('composer/send', {
    taskId, clientMessageId: 'steer-later', text: 'obsolete steer', mentions: [], focusSeatId: seat.id, followUpMode: 'steer',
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
    taskId, clientMessageId: 'new-member', text: 'new member turn', mentions: [], focusSeatId: newSeat.id,
  });
  const runningNew = await until(() => adapters.antigravity.sent[0], 'new seat turn');
  const gate = await kernel.orchestrator.handleMcpTool(
    { taskId, seatId: seat.id, role: 'member' }, 'ask_user', { question: 'post-checkpoint decision' },
  ) as { gateSeq: BoardSeq };
  const assignmentId = 'asg_later' as AssignmentId;
  kernel.store.workflow.insertAssignment({ title: '测试交付',
    id: assignmentId, taskId, seatId: seat.id, state: 'in_review', brief: 'later assignment', reviewRound: 1,
    checkerSeatIds: [leadId], deliverySha: null, createdAt: Date.now(), updatedAt: Date.now(),
  });
  await kernel.rpc.call('composer/send', {
    taskId, clientMessageId: 'queued-later', text: 'obsolete queue', mentions: [], focusSeatId: seat.id, followUpMode: 'queue',
  });
  assert.equal(kernel.store.board.listQueued(taskId).length, 1);
  const plan = [{ content: '回退后应清除', status: 'in_progress' as const }];
  kernel.orchestrator.seatPlans.onPlanEvent(taskId, leadId, plan);
  kernel.orchestrator.seatPlans.onPlanEvent(taskId, seat.id, plan);
  assert.equal(kernel.orchestrator.getTaskSnapshot(taskId).seatPlans.length, 2);

  const target = { taskId, turnSeq: event.seq };
  const { rollbackImpact } = await kernel.rpc.call('checkpoint/get', target);
  assert.deepEqual(rollbackImpact, {
    restoreIntegration: true, leadUsesProjectDir: true, mergedIntoTarget: false, restoreBlockedReason: null,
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
  assert.equal(kernel.store.gates.pendingGates(taskId, ['ask_user']).some((e) => e.seq === gate.gateSeq), false);
  assert.equal(kernel.store.workflow.getAssignment(taskId, assignmentId)?.state, 'cancelled');
  for (const id of [leadId, seat.id]) {
    assert.equal(kernel.store.board.lastCheckpointRollback(taskId, id, receiptSeq + 1)?.seq, receiptSeq);
    assert.ok(kernel.store.runtime.sessionsOfSeat(taskId, id).every((session) => session.nativeId === null));
  }
  const receipt = kernel.store.board.getEvent(taskId, receiptSeq)?.payload as { recoveryRefs: Array<{ seatId: typeof seat.id | null; ref: string }> };
  for (const [id, value] of [[null, 'integration later'], [seat.id, 'member later'], [newSeat.id, 'new member later']] as const) {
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
    title: 'Other live task', projectDir: repo,
    lead: { backend: 'antigravity', modelId: 'test', effort: null }, permission: 'auto_edit',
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
  assert.deepEqual((kernel.store.board.getEvent(taskId, partial.receiptSeq)?.payload as { dismissalFailures: string[] })
    .dismissalFailures, [local.id]);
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
  assert.equal(workspaceRoster.some((entry) => entry.handle === local.handle), false);
  assert.ok(kernel.store.board.lastCheckpointRollback(taskId, externalCopy.id, Number.MAX_SAFE_INTEGER));
  assert.equal(kernel.store.board.lastCheckpointRollback(otherId, external!.id, Number.MAX_SAFE_INTEGER), null);
  assert.equal(lead.opened.at(-1)?.opts.cwd, repo);
  await checkMain();
});

test('restore_files is blocked after merge/apply while keep_changes and historical forks remain available', async (t) => {
  const { kernel, taskId, leadId, repo, adapters, checkMain } = await fixture(t);
  const lead = adapters['claude-code'];
  const selected = await until(() => kernel.store.board.page(taskId, undefined, 10).find((e) => marker(e)?.scope === 'task'), 'lead checkpoint');
  const integration = kernel.store.runtime.worktree(taskId, null)!;
  await put(integration.path, 'merged-file.txt', 'integrated on target');
  await git(integration.path, 'add', 'merged-file.txt');
  await git(integration.path, 'commit', '-m', 'integration candidate');
  const preview = await kernel.rpc.call('merge/preview', { taskId });
  assert.equal((await kernel.rpc.call('merge/apply', {
    taskId, expectedTargetHead: preview.targetHead, expectedCandidateSha: preview.candidateSha,
  })).status, 'merged');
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

test('lead MCP tools target one member and may select their latest checkpoint', async (t) => {
  const { kernel, taskId, leadId, seat, wt, send, finish, checkMain } = await fixture(t);
  const lead = { taskId, seatId: leadId, role: 'lead' as const };
  const member = { taskId, seatId: seat.id, role: 'member' as const };
  await put(wt.path, 'tracked.txt', 'member before');
  const turn = await send('member source');
  await put(wt.path, 'tracked.txt', 'member after');
  const event = await finish(turn.handle, 'member answer');
  for (const tool of ['rollback_seat', 'fork_seat']) {
    assert.equal(isToolAllowedForRole(tool, 'lead'), true);
    assert.equal(isToolAllowedForRole(tool, 'member'), false);
    await assert.rejects(kernel.orchestrator.handleMcpTool(member, tool, { seatHandle: seat.handle, mode: 'restore_files' }));
  }
  const fork = await kernel.orchestrator.handleMcpTool(lead, 'fork_seat', { seatHandle: seat.handle }) as CreatedTaskSnapshot;
  assert.equal(await get(fork.worktrees[0]!.path, 'tracked.txt'), 'member after');
  const leadEvent = kernel.store.board.page(taskId, undefined, 10).find((e) => marker(e)?.scope === 'task')!;
  await assert.rejects(kernel.orchestrator.handleMcpTool(lead, 'rollback_seat', {
    seatHandle: seat.id, turnSeq: leadEvent.seq, mode: 'restore_files',
  }), /该成员/);
  await kernel.orchestrator.handleMcpTool(lead, 'rollback_seat', { seatHandle: seat.id, turnSeq: event.seq, mode: 'restore_files' });
  assert.equal(await get(wt.path, 'tracked.txt'), 'member before');
  assert.equal(kernel.store.board.lastCheckpointRollback(taskId, leadId, Number.MAX_SAFE_INTEGER), null);
  await checkMain();
});

test('a task checkpoint in a non-Git project retains dialogue and leaves project files intact', async (t) => {
  const { kernel, repo, adapters } = await fixture(t);
  const projectDir = path.join(path.dirname(repo), 'non-git');
  await fs.mkdir(projectDir);
  await put(projectDir, 'notes.txt', 'user notes');
  const created = await createCheckpointTask(kernel, 'Non-Git', projectDir);
  const taskId = created.task.id;
  const lead = adapters['claude-code'];
  const turn = await sendLead(kernel, lead, taskId, 'non-git-source', 'non-git prompt', 'non-Git lead');
  lead.text(turn.handle, 'non-git answer');
  lead.finish(turn.handle);
  const event = await until(() => kernel.store.board.page(taskId, undefined, 10).find((e) => marker(e)?.scope === 'task'), 'non-Git checkpoint');
  const target = { taskId, turnSeq: event.seq };
  const page = await kernel.rpc.call('board/page', { taskId, limit: 10 });
  const projectedMarker = marker(page.find((candidate) => candidate.seq === event.seq)!);
  assert.ok(projectedMarker?.before && projectedMarker.after);
  assert.equal('taskSnapshots' in projectedMarker, false);
  const info = await kernel.rpc.call('checkpoint/get', target);
  assert.equal(info.before, true);
  assert.equal(info.after, true);
  assert.equal(info.rollbackImpact?.restoreIntegration, false);
  await put(projectDir, 'notes.txt', 'more user notes');
  await kernel.rpc.call('checkpoint/rollback', { ...target, confirmed: true, mode: 'restore_files' });
  assert.equal(await get(projectDir, 'notes.txt'), 'more user notes');
  const fork = await kernel.rpc.call('checkpoint/fork', { ...target, phase: 'after' });
  assert.deepEqual(fork.worktrees, []);
  const continued = await sendLead(kernel, lead, fork.task.id, 'non-git-fork', 'non-git follow-up', 'non-Git fork lead');
  assert.match(continued.input.text, /non-git prompt[\s\S]*non-git answer/);
  lead.finish(continued.handle);
});

test('a conflict restoring one task worktree compensates earlier restores without dismissing members', async (t) => {
  const { kernel, taskId, wt, leadId, adapters, checkMain } = await fixture(t);
  const lead = adapters['claude-code'];
  const integration = kernel.store.runtime.worktree(taskId, null)!;
  await put(integration.path, 'tracked.txt', 'integration snapshot');
  await put(wt.path, 'formerly-staged.txt', 'historical');
  await git(wt.path, 'add', 'formerly-staged.txt');
  const turn = await sendLead(kernel, lead, taskId, 'cascade-conflict', 'conflict checkpoint', 'conflict checkpoint lead');
  lead.text(turn.handle, 'conflict selected reply');
  lead.finish(turn.handle);
  const event = await until(() => kernel.store.board.page(taskId, undefined, 10)
    .find((e) => e.body === 'conflict selected reply'), 'conflict checkpoint event');
  await put(integration.path, 'tracked.txt', 'keep on failed rewind');
  await git(wt.path, 'rm', '--cached', '--force', 'formerly-staged.txt');
  await put(wt.path, 'formerly-staged.txt', 'uncaptured file');
  const [newSeat] = await hireSeats(kernel.orchestrator, taskId, leadId, [
    { handle: 'read-later', access: 'read', backend: 'antigravity', modelId: 'test' },
  ]);
  const target = { taskId, turnSeq: event.seq, confirmed: true as const, mode: 'restore_files' as const };
  await assert.rejects(kernel.rpc.call('checkpoint/rollback', target), /本地文件冲突/);
  assert.equal(await get(integration.path, 'tracked.txt'), 'keep on failed rewind');
  assert.equal(await get(wt.path, 'formerly-staged.txt'), 'uncaptured file');
  assert.equal(kernel.store.tasks.getSeat(taskId, newSeat!.id)?.lifecycle, 'active');
  assert.equal(kernel.store.board.lastCheckpointRollback(taskId, leadId, Number.MAX_SAFE_INTEGER), null);
  await checkMain();
});

test('shutdown records an interrupted active turn with both checkpoints available after restart', async (t) => {
  const { kernel, open, taskId, repo, wt, seat, adapters, send, checkMain } = await fixture(t, true);
  await put(wt.path, 'tracked.txt', 'before interruption');
  const { handle } = await send('in progress during shutdown');
  adapters.codex.text(handle, 'partial reply');
  const close = adapters.codex.close.bind(adapters.codex);
  adapters.codex.close = async (active) => {
    await delay(30);
    await put(wt.path, 'tracked.txt', 'last write before shutdown');
    await close(active);
  };
  const earlierSeq = kernel.store.board.headSeq(taskId) ?? 0;
  await kernel.close();

  const restarted = await open();
  try {
    const events = restarted.store.board.eventsAfter(taskId, earlierSeq);
    const turns = events.filter((event) => marker(event));
    assert.equal(turns.length, 1);
    const [turn] = turns;
    assert.equal((turn!.payload as StoredTurnMessage).turnEnd?.stopReason, 'interrupted');
    assert.equal(turn!.body, 'partial reply');
    const target = { taskId, turnSeq: turn!.seq };
    const restartedGot = await restarted.rpc.call('checkpoint/get', target);
    assert.match(restartedGot.stateToken ?? '', /^cp_[0-9a-f]{32}$/);
    const { stateToken: _rst, ...restartedRest } = restartedGot;
    assert.deepEqual(restartedRest, { ...target, seatId: seat.id, scope: 'seat', before: true, after: true });
    const key = marker(turn!)!.key;
    assert.equal(await git(repo, 'show', `${checkpointRef(taskId, seat.id, key, 'before')}:tracked.txt`), 'before interruption');
    const fork = await restarted.rpc.call('checkpoint/fork', { ...target, phase: 'after' });
    assert.equal(await get(fork.worktrees[0]!.path, 'tracked.txt'), 'last write before shutdown');
    await checkMain();
  } finally { await restarted.close(); }
});

test('capture index reuse is bounded and notices changes to rules and restored paths', async (t) => {
  const { kernel, taskId, wt, seat, repo } = await fixture(t);
  const root = path.join(repo, '.git', 'swarmide-checkpoint-indexes');
  const capture = async (phase: string) => {
    const ref = checkpointRef(taskId, seat.id, 'kt_cacheTest', phase);
    await kernel.worktrees.captureTurnCheckpoint(wt, repo, ref);
    return ref;
  };
  await git(wt.path, 'config', 'core.autocrlf', 'false');
  await fs.mkdir(path.join(wt.path, 'sub'));
  await put(wt.path, 'sub/file.txt', 'staged');
  await git(wt.path, 'add', 'sub/file.txt');
  await put(wt.path, 'sub/file.txt', 'one\r\ntwo\r\n');
  const first = await capture('first');
  assert.equal(await git(repo, 'show', `${first}:sub/file.txt`), 'one\r\ntwo\r\n');
  const trace = path.join(path.dirname(repo), 'git-trace.jsonl');
  const previousTrace = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = trace;
  let repeat: string;
  try { repeat = await capture('repeat'); }
  finally {
    if (previousTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = previousTrace;
  }
  assert.equal(await git(repo, 'show', `${repeat}:sub/file.txt`), 'one\r\ntwo\r\n');
  const invocations = (await fs.readFile(trace, 'utf8')).trim().split('\n')
    .map((line) => JSON.parse(line) as { event: string; argv?: string[] })
    .filter((event) => event.event === 'start').map((event) => event.argv ?? []);
  const commands = invocations.flat();
  assert.ok(commands.includes('add'));
  assert.ok(!commands.includes('read-tree'), 'reuse bypasses rebuilding the working index');
  // Config is read through fixed key patterns only, never as a full listing.
  const configReads = invocations.filter((argv) => argv[1] === 'config');
  assert.ok(configReads.length > 0);
  for (const argv of configReads) {
    assert.ok(argv.includes('--get-regexp') && !argv.includes('--list'), argv.join(' '));
    assert.match(argv.at(-1)!, /^\^(\(core|filter)/);
  }

  await put(wt.path, 'sub/.gitattributes', '*.txt text eol=lf\n');
  const attributes = await capture('attributes');
  assert.equal(await git(repo, 'show', `${attributes}:sub/file.txt`), 'one\ntwo\n');
  await fs.unlink(path.join(wt.path, 'sub/.gitattributes'));
  await git(wt.path, 'config', 'core.autocrlf', 'true');
  const config = await capture('config');
  assert.equal(await git(repo, 'show', `${config}:sub/file.txt`), 'one\ntwo\n');

  await fs.unlink(path.join(wt.path, 'sub', 'file.txt'));
  const removed = await capture('removed');
  assert.notEqual((await gitExec(repo, ['show', `${removed}:sub/file.txt`])).code, 0);
  await put(wt.path, 'sub/file.txt', 'reappeared');
  const reappeared = await capture('reappeared');
  assert.equal(await git(repo, 'show', `${reappeared}:sub/file.txt`), 'reappeared');

  // An external clean filter disables reuse.
  await git(wt.path, 'config', 'filter.fake.clean', 'cat');
  await capture('filtered');
  assert.ok(!(await fs.readdir(root)).includes(sha256(wt.path)));
  await git(wt.path, 'config', '--unset', 'filter.fake.clean');

  const expired = path.join(root, 'f'.repeat(64));
  await fs.mkdir(expired);
  const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
  await fs.utimes(expired, old, old);
  for (let i = 0; i < 18; i++) await fs.mkdir(path.join(root, i.toString(16).padStart(64, '0')));
  await capture('pruned');
  assert.equal((await fs.readdir(root)).length, 16);
  await assert.rejects(fs.stat(expired), { code: 'ENOENT' });
});

test('nested checkouts are single gitlinks and rollback protects initialized submodules', async (t) => {
  const { kernel, taskId, wt, repo, send, finish } = await fixture(t);
  const nested = path.join(wt.path, 'nested');
  const untracked = path.join(wt.path, 'local-nested');
  for (const directory of [nested, untracked]) {
    await fs.mkdir(directory);
    await git(directory, 'init', '-b', 'main');
    await git(directory, 'config', 'user.name', 'Test');
    await git(directory, 'config', 'user.email', 'test@example.invalid');
    await put(directory, 'inner.txt', 'initial nested content');
    await git(directory, 'add', '.');
    await git(directory, 'commit', '-m', 'nested base');
  }
  const original = (await git(nested, 'rev-parse', 'HEAD')).trim();
  // A real gitlink in the outer repository. A .gitmodules mapping changes
  // initialization, but neither the snapshot nor rollback should recurse inside.
  await git(wt.path, 'add', 'nested');
  await git(wt.path, 'config', '-f', '.gitmodules', 'submodule.nested.path', 'nested');
  await git(wt.path, 'config', '-f', '.gitmodules', 'submodule.nested.url', nested);
  await git(wt.path, 'add', '.gitmodules');
  await git(wt.path, 'config', 'submodule.recurse', 'true');
  const { handle } = await send('move nested checkout');
  await put(nested, 'inner.txt', 'committed nested content');
  await git(nested, 'add', 'inner.txt');
  await git(nested, 'commit', '-m', 'move nested head');
  const moved = (await git(nested, 'rev-parse', 'HEAD')).trim();
  await put(nested, 'inner.txt', 'keep nested dirty file');
  const event = await finish(handle);
  const target = { taskId, turnSeq: event.seq };
  const key = marker(event)!.key;
  const id = wt.seatId!;
  const before = await git(repo, 'ls-tree', checkpointRef(taskId, id, key, 'before'), 'nested', 'local-nested');
  const after = await git(repo, 'ls-tree', checkpointRef(taskId, id, key, 'after'), 'nested', 'local-nested');
  assert.equal(before, `160000 commit ${original}\tnested\n`);
  assert.equal(after, `160000 commit ${moved}\tnested\n`);
  await assert.rejects(kernel.rpc.call('checkpoint/rollback', { ...target, confirmed: true, mode: 'restore_files' }), /变更已检出的嵌套仓库/);
  assert.equal(await get(nested, 'inner.txt'), 'keep nested dirty file');
  const fork = await kernel.rpc.call('checkpoint/fork', { ...target, phase: 'after' });
  assert.equal(await git(fork.worktrees[0]!.path, 'ls-tree', 'HEAD', 'nested', 'local-nested'), after);
  await assert.rejects(get(path.join(fork.worktrees[0]!.path, 'nested'), 'inner.txt'), { code: 'ENOENT' });
});

test('a restore that fails part way puts written files back and leaves index and branch alone', async (t) => {
  const { kernel, taskId, wt, send, finish } = await fixture(t);
  const locked = path.join(wt.path, 'locked');
  await fs.mkdir(locked);
  await put(wt.path, 'locked/b.txt', 'b before');
  await put(wt.path, 'restored.txt', 'removed during turn');
  await git(wt.path, 'add', 'locked/b.txt', 'restored.txt');
  await put(wt.path, 'tracked.txt', 'a before');
  const { handle } = await send('turn to rewind');
  await put(wt.path, 'tracked.txt', 'a after');
  await put(wt.path, 'locked/b.txt', 'b after');
  await git(wt.path, 'rm', '-q', '--cached', 'restored.txt');
  await fs.unlink(path.join(wt.path, 'restored.txt'));
  const event = await finish(handle);
  const head = await git(wt.path, 'rev-parse', 'HEAD');
  const staged = await git(wt.path, 'ls-files', '-s');
  // Git writes tracked.txt and restored.txt but cannot replace the file inside locked/.
  await fs.chmod(locked, 0o555);
  try {
    await assert.rejects(
      kernel.rpc.call('checkpoint/rollback', { taskId, turnSeq: event.seq, confirmed: true, mode: 'restore_files' }),
      /工作树已恢复原状/,
    );
  } finally { await fs.chmod(locked, 0o755); }
  assert.equal(await get(wt.path, 'tracked.txt'), 'a after');
  assert.equal(await get(wt.path, 'locked/b.txt'), 'b after');
  await assert.rejects(get(wt.path, 'restored.txt'), { code: 'ENOENT' });
  assert.equal(await git(wt.path, 'ls-files', '-s'), staged);
  assert.equal(await git(wt.path, 'rev-parse', 'HEAD'), head);
});

test('a failed restore never deletes through a symlink that Git could not replace', async (t) => {
  const { kernel, taskId, wt, send, finish } = await fixture(t);
  const sub = path.join(wt.path, 'sub');
  await fs.mkdir(sub);
  await fs.mkdir(path.join(sub, 'link'));
  await put(sub, 'link/f.txt', 'checkpoint directory file');
  await git(wt.path, 'add', 'sub/link/f.txt');
  const { handle } = await send('turn that swaps a directory for a symlink');
  // Later state: sub/link becomes a tracked symlink to an unrelated local directory.
  await git(wt.path, 'rm', '-q', '-r', '--cached', 'sub/link');
  await fs.rm(path.join(sub, 'link'), { recursive: true });
  const outside = path.join(wt.path, 'outside');
  await fs.mkdir(outside);
  await put(outside, 'f.txt', 'unrelated local file');
  await fs.symlink('../outside', path.join(sub, 'link'));
  await git(wt.path, 'add', 'sub/link');
  const event = await finish(handle);
  const head = await git(wt.path, 'rev-parse', 'HEAD');
  const staged = await git(wt.path, 'ls-files', '-s');
  // Git cannot remove the symlink inside a read-only directory, so it never
  // creates sub/link/f.txt. The compensation must not follow the link.
  await fs.chmod(sub, 0o555);
  try {
    await assert.rejects(
      kernel.rpc.call('checkpoint/rollback', { taskId, turnSeq: event.seq, confirmed: true, mode: 'restore_files' }),
      /工作树已恢复原状/,
    );
  } finally { await fs.chmod(sub, 0o755); }
  assert.equal(await get(outside, 'f.txt'), 'unrelated local file');
  assert.equal(await fs.readlink(path.join(sub, 'link')), '../outside');
  assert.equal(await git(wt.path, 'ls-files', '-s'), staged);
  assert.equal(await git(wt.path, 'rev-parse', 'HEAD'), head);
});

async function waitFor(pred: () => boolean, label: string, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`waitFor timeout: ${label}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

function initTempRepo(dir: string): void {
  fsSync.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@swarmide.local'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'SwarmIDE Test'], { cwd: dir });
  fsSync.writeFileSync(path.join(dir, 'app.ts'), 'export const v = 1;\n', 'utf8');
  execFileSync('git', ['add', 'app.ts'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
}

test('checkpoint/get stateToken & checkpoint/rollback expectedStateToken drift guard', async () => {
  const base = fsSync.mkdtempSync(path.join(os.tmpdir(), 'swarmide-cp-token-'));
  try {
    const repoDir = path.join(base, 'repo') as AbsPath;
    initTempRepo(repoDir);
    const adapters = makeFakeAdapters();
    adapters.codex.autoFinish = false;
    const k = await createKernel({
      dataDir: path.join(base, 'data') as AbsPath,
      dbPath: ':memory:',
      worktreeRoot: path.join(base, 'wt') as AbsPath,
      startMcp: false,
      adapters,
    });
    try {
      const snap = await k.orchestrator.createTask({
        title: '检查点令牌测试', projectDir: repoDir,
        lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'auto_edit',
      });
      const taskId = snap.task.id;
      const [dev] = await hireSeats(k.orchestrator, taskId, snap.task.leadSeatId, [
        { handle: '开发', access: 'write', backend: 'codex', modelId: 'gpt-5' },
      ]);
      await k.orchestrator.handleMcpTool({ taskId, seatId: snap.task.leadSeatId, role: 'lead' }, 'assign', { title: '测试派活',
        seatHandle: '开发', brief: '修改 app.ts', checkers: [],
      });
      await waitFor(() => adapters.codex.sent.length === 1, 'dev turn started');
      const devWt = k.store.runtime.worktree(taskId, dev!.id)!;
      fsSync.writeFileSync(path.join(devWt.path, 'app.ts'), 'export const v = 200;\n', 'utf8');
      adapters.codex.text(adapters.codex.sent[0]!.handle, '已修改');
      adapters.codex.finish(adapters.codex.sent[0]!.handle, 'end_turn');
      await waitFor(() => k.store.tasks.getSeat(taskId, dev!.id)?.runtime === 'idle', 'dev turn finished');

      const turnEv = k.store.board.page(taskId, undefined, 20).findLast((e) => e.kind === 'agent_message' && e.from.kind === 'seat' && e.from.seatId === dev!.id)!;
      const info1 = await k.orchestrator.getTurnCheckpoint({ taskId, turnSeq: turnEv.seq });
      assert.equal(info1.before, true);
      assert.ok(info1.stateToken && info1.stateToken.startsWith('cp_'));

      // Drift the worktree after checkpoint/get -> rollback with stale token MUST reject with conflict & not touch file
      fsSync.writeFileSync(path.join(devWt.path, 'app.ts'), 'export const v = 999;\n', 'utf8');
      await assert.rejects(
        () => k.orchestrator.rollbackTurn({
          taskId, turnSeq: turnEv.seq, mode: 'restore_files', confirmed: true, expectedStateToken: info1.stateToken,
        }),
        (err: { code?: string }) => err.code === 'conflict',
      );
      assert.equal(fsSync.readFileSync(path.join(devWt.path, 'app.ts'), 'utf8'), 'export const v = 999;\n', 'stale rollback must not modify worktree');

      // Drift 1 (staged index blob change): keep file MM with constant disk content C, change staged blob from A -> B
      fsSync.writeFileSync(path.join(devWt.path, 'app.ts'), 'export const v = "A";\n', 'utf8');
      execFileSync('git', ['add', 'app.ts'], { cwd: devWt.path });
      fsSync.writeFileSync(path.join(devWt.path, 'app.ts'), 'export const v = "C";\n', 'utf8');
      const mmInfo1 = await k.orchestrator.getTurnCheckpoint({ taskId, turnSeq: turnEv.seq });
      // Replace staged blob A -> B while restoring disk content back to identical C (same HEAD, same MM, same disk C)
      fsSync.writeFileSync(path.join(devWt.path, 'app.ts'), 'export const v = "B";\n', 'utf8');
      execFileSync('git', ['add', 'app.ts'], { cwd: devWt.path });
      fsSync.writeFileSync(path.join(devWt.path, 'app.ts'), 'export const v = "C";\n', 'utf8');
      await assert.rejects(
        () => k.orchestrator.rollbackTurn({
          taskId, turnSeq: turnEv.seq, mode: 'restore_files', confirmed: true, expectedStateToken: mmInfo1.stateToken,
        }),
        (err: { code?: string }) => err.code === 'conflict',
      );
      assert.equal(execFileSync('git', ['show', ':app.ts'], { cwd: devWt.path, encoding: 'utf8' }), 'export const v = "B";\n', 'stale rollback must not overwrite staged blob B');

      // Drift 2 (beyond 200 dirty files): mutate ONLY the 205th dirty file with same-length content
      for (let i = 1; i <= 205; i++) {
        fsSync.writeFileSync(path.join(devWt.path, `dirty-${String(i).padStart(3, '0')}.txt`), `val-${String(i).padStart(3, '0')}\n`, 'utf8');
      }
      const manyInfo1 = await k.orchestrator.getTurnCheckpoint({ taskId, turnSeq: turnEv.seq });
      fsSync.writeFileSync(path.join(devWt.path, 'dirty-205.txt'), 'val-999\n', 'utf8');
      await assert.rejects(
        () => k.orchestrator.rollbackTurn({
          taskId, turnSeq: turnEv.seq, mode: 'restore_files', confirmed: true, expectedStateToken: manyInfo1.stateToken,
        }),
        (err: { code?: string }) => err.code === 'conflict',
      );
      assert.equal(fsSync.readFileSync(path.join(devWt.path, 'dirty-205.txt'), 'utf8'), 'val-999\n', '205th dirty file change must block stale rollback');

      // Re-fetch token -> token changed, and rollback with fresh token succeeds
      const info2 = await k.orchestrator.getTurnCheckpoint({ taskId, turnSeq: turnEv.seq });
      assert.notEqual(info2.stateToken, manyInfo1.stateToken);
      const res = await k.orchestrator.rollbackTurn({
        taskId, turnSeq: turnEv.seq, mode: 'restore_files', confirmed: true, expectedStateToken: info2.stateToken,
      });
      assert.ok(res.receiptSeq > turnEv.seq);
      assert.equal(fsSync.readFileSync(path.join(devWt.path, 'app.ts'), 'utf8'), 'export const v = 1;\n');
    } finally {
      await k.close();
    }
  } finally {
    fsSync.rmSync(base, { recursive: true, force: true });
  }
});
