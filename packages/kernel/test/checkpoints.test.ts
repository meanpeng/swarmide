import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import type { AgentMessagePayload, AssignmentId, BoardEvent } from '@swarmide/shared';
import { createKernel } from '../src/kernel';
import { checkpointRef } from '../src/worktree/checkpoints';
import { gitExec, gitOrThrow } from '../src/worktree/git';
import { hireSeats, makeFakeAdapters } from './helpers/flow';

const git = (dir: string, ...args: string[]) => gitOrThrow(dir, args);
const put = (dir: string, name: string, value: string) => fs.writeFile(path.join(dir, name), value);
const get = (dir: string, name: string) => fs.readFile(path.join(dir, name), 'utf8');
const marker = (event: BoardEvent) => (event.payload as AgentMessagePayload | null)?.checkpoint;

async function until<T>(probe: () => T | undefined, label: string): Promise<T> {
  const end = Date.now() + 12000;
  while (Date.now() < end) {
    const value = probe();
    if (value) return value;
    await delay(15);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function fixture(t: { after(fn: () => Promise<void>): void }, persistent = false) {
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
    rosterPath: path.join(root, 'roster.md'), adapters: engines, worktree: { cloneDepDirs: [] },
  });
  const kernel = await open(adapters);
  t.after(async () => {
    await kernel.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const task = await kernel.rpc.call('task/create', {
    title: 'Checkpoint test', projectDir: repo, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'auto_edit',
  });
  const taskId = task.task.id;
  const [seat] = await hireSeats(kernel.orchestrator, taskId, task.task.leadSeatId, [
    { handle: 'writer', access: 'write', backend: 'codex', modelId: 'codex' },
  ]);
  const sourceLead = await until(() => adapters['claude-code'].sent[0], 'staffing acknowledgement');
  adapters['claude-code'].finish(sourceLead.handle);
  const wt = seat?.worktree;
  assert.ok(wt);
  const send = async (message: string) => {
    const expected = adapters.codex.sent.length;
    await kernel.rpc.call('composer/send', { taskId, clientMessageId: message, text: message, mentions: [], focusSeatId: seat.id });
    return until(() => adapters.codex.sent[expected], message);
  };
  const finish = (handle: Parameters<typeof adapters.codex.finish>[0], body?: string) => {
    const observed = kernel.store.headSeq(taskId) ?? 0;
    if (body) adapters.codex.text(handle, body);
    adapters.codex.finish(handle);
    return until(() => kernel.store.eventsAfter(taskId, observed).find((event) => marker(event)), 'checkpoint row');
  };
  const checkMain = async () => {
    assert.equal(await git(repo, 'show', ':tracked.txt'), 'main unsaved');
    assert.equal(await get(repo, 'tracked.txt'), 'main unstaged');
    assert.equal(await get(repo, 'main-only.txt'), 'main local file');
    assert.equal((await git(repo, 'branch', '--show-current')).trim(), 'main');
  };
  return { kernel, open, taskId, repo, wt, seat, adapters, send, finish, checkMain };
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
  assert.deepEqual(await kernel.rpc.call('checkpoint/get', target), { ...target, seatId: seat.id, before: true, after: true });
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
  const recovery = (kernel.store.getEvent(taskId, receiptSeq)?.payload as { recoveryRef: string }).recoveryRef;
  assert.equal(await git(repo, 'show', `${recovery}:tracked.txt`), 'later commit');
  assert.equal(await git(repo, 'show', `${recovery}^2:new staged.txt`), 'new staged');
  assert.notEqual((await gitExec(repo, ['show', `${recovery}:new local.txt`])).code, 0);
  assert.equal(kernel.store.getSeat(taskId, seat.id)?.currentSessionId, null);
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

  await kernel.rpc.call('composer/send', { taskId: after.task.id, clientMessageId: 'fork-input', text: 'follow-up', mentions: [], focusSeatId: null });
  const sent = await until(() => adapters['claude-code'].sent.find((entry) => entry.input.text.includes('follow-up')), 'fork lead turn');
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
  const leadCheckpoint = await until(() => kernel.store.page(after.task.id, undefined, 10).find((e) => marker(e)), 'fork lead checkpoint');

  await put(writerWt!.path, 'accepted.txt', 'accepted member delivery');
  const delivery = await kernel.worktrees.commitSeatWork(after.task.id, inheritedWriter, 'member delivery');
  assert.ok(delivery?.committed);
  const now = Date.now();
  const deliveryId = 'asg_forkDelivery' as AssignmentId;
  kernel.store.insertAssignment({
    id: deliveryId, taskId: after.task.id, seatId: inheritedWriter.id, brief: 'member delivery',
    state: 'accepted', reviewRound: 1, checkerSeatIds: [after.task.leadSeatId], deliverySha: delivery.sha,
    createdAt: now, updatedAt: now,
  });
  const integrated = await kernel.worktrees.integrateSeatBranch(after.task.id, inheritedWriter.id, { sha: delivery.sha, validate() {} });
  const rollback = { taskId: after.task.id, turnSeq: leadCheckpoint.seq, confirmed: true as const };
  await assert.rejects(kernel.rpc.call('checkpoint/rollback', { ...rollback, mode: 'restore_files' }), /已合入的成员交付/);
  await kernel.rpc.call('checkpoint/rollback', { ...rollback, mode: 'keep_changes' });
  const preview = await kernel.rpc.call('merge/preview', { taskId: after.task.id });
  assert.equal(preview.candidateSha, integrated.integrationHead);
  assert.equal(kernel.store.worktree(after.task.id, inheritedWriter.id)?.state, 'merged');
  assert.equal(kernel.store.getAssignment(after.task.id, deliveryId)?.state, 'accepted');
  assert.equal(await get(afterWt.path, 'accepted.txt'), 'accepted member delivery');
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
  const earlierSeq = kernel.store.headSeq(taskId) ?? 0;
  await kernel.close();

  const restarted = await open();
  try {
    const events = restarted.store.eventsAfter(taskId, earlierSeq);
    const turns = events.filter((event) => marker(event));
    assert.equal(turns.length, 1);
    const [turn] = turns;
    assert.equal((turn!.payload as AgentMessagePayload).turnEnd?.stopReason, 'interrupted');
    assert.equal(turn!.body, 'partial reply');
    const target = { taskId, turnSeq: turn!.seq };
    assert.deepEqual(await restarted.rpc.call('checkpoint/get', target), { ...target, seatId: seat.id, before: true, after: true });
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
  assert.deepEqual(await fs.readdir(root), []);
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
