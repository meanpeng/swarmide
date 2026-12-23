// Restore safety: non-Git projects, conflicts, shutdown, capture index reuse, submodules, partial failure, state tokens.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import type { AbsPath } from '@swarmide/shared';
import type { StoredTurnMessage } from '../src/util/turn-message';
import { createKernel } from '../src/kernel';
import { sha256 } from '../src/util/ids';
import { checkpointRef } from '../src/worktree/checkpoints';
import { gitExec } from '../src/worktree/git';
import { hireSeats, makeFakeAdapters } from './helpers/flow';
import { createCheckpointTask, fixture, get, git, marker, put, sendLead, until } from './helpers/checkpoint';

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
  const event = await until(
    () => kernel.store.board.page(taskId, undefined, 10).find((e) => marker(e)?.scope === 'task'),
    'non-Git checkpoint',
  );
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
  const event = await until(
    () => kernel.store.board.page(taskId, undefined, 10).find((e) => e.body === 'conflict selected reply'),
    'conflict checkpoint event',
  );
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
  } finally {
    await restarted.close();
  }
});

test('capture index reuse is bounded and notices changes to rules and restored paths', async (t) => {
  const { kernel, taskId, wt, seat, repo } = await fixture(t);
  // A clean filter from the machine's own config (Git LFS on CI runners) would rightly disable the reuse under test.
  const machineConfig = { GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' };
  const previousConfig = Object.keys(machineConfig).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, machineConfig);
  t.after(() => {
    for (const [key, value] of previousConfig) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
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
  try {
    repeat = await capture('repeat');
  } finally {
    if (previousTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = previousTrace;
  }
  assert.equal(await git(repo, 'show', `${repeat}:sub/file.txt`), 'one\r\ntwo\r\n');
  const invocations = (await fs.readFile(trace, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { event: string; argv?: string[] })
    .filter((event) => event.event === 'start')
    .map((event) => event.argv ?? []);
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
  await assert.rejects(
    kernel.rpc.call('checkpoint/rollback', { ...target, confirmed: true, mode: 'restore_files' }),
    /变更已检出的嵌套仓库/,
  );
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
  } finally {
    await fs.chmod(locked, 0o755);
  }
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
  } finally {
    await fs.chmod(sub, 0o755);
  }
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
        title: '检查点令牌测试',
        projectDir: repoDir,
        lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
        permission: 'auto_edit',
      });
      const taskId = snap.task.id;
      const [dev] = await hireSeats(k.orchestrator, taskId, snap.task.leadSeatId, [
        { handle: '开发', access: 'write', backend: 'codex', modelId: 'gpt-5' },
      ]);
      await k.orchestrator.handleMcpTool({ taskId, seatId: snap.task.leadSeatId, role: 'lead' }, 'assign', {
        title: '测试派活',
        seatHandle: '开发',
        brief: '修改 app.ts',
        checkers: [],
      });
      await waitFor(() => adapters.codex.sent.length === 1, 'dev turn started');
      const devWt = k.store.runtime.worktree(taskId, dev!.id)!;
      fsSync.writeFileSync(path.join(devWt.path, 'app.ts'), 'export const v = 200;\n', 'utf8');
      adapters.codex.text(adapters.codex.sent[0]!.handle, '已修改');
      adapters.codex.finish(adapters.codex.sent[0]!.handle, 'end_turn');
      await waitFor(() => k.store.tasks.getSeat(taskId, dev!.id)?.runtime === 'idle', 'dev turn finished');

      const turnEv = k.store.board
        .page(taskId, undefined, 20)
        .findLast((e) => e.kind === 'agent_message' && e.from.kind === 'seat' && e.from.seatId === dev!.id)!;
      const info1 = await k.orchestrator.getTurnCheckpoint({ taskId, turnSeq: turnEv.seq });
      assert.equal(info1.before, true);
      assert.ok(info1.stateToken && info1.stateToken.startsWith('cp_'));

      // Drift the worktree after checkpoint/get -> rollback with stale token MUST reject with conflict & not touch file
      fsSync.writeFileSync(path.join(devWt.path, 'app.ts'), 'export const v = 999;\n', 'utf8');
      await assert.rejects(
        () =>
          k.orchestrator.rollbackTurn({
            taskId,
            turnSeq: turnEv.seq,
            mode: 'restore_files',
            confirmed: true,
            expectedStateToken: info1.stateToken,
          }),
        (err: { code?: string }) => err.code === 'conflict',
      );
      assert.equal(
        fsSync.readFileSync(path.join(devWt.path, 'app.ts'), 'utf8'),
        'export const v = 999;\n',
        'stale rollback must not modify worktree',
      );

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
        () =>
          k.orchestrator.rollbackTurn({
            taskId,
            turnSeq: turnEv.seq,
            mode: 'restore_files',
            confirmed: true,
            expectedStateToken: mmInfo1.stateToken,
          }),
        (err: { code?: string }) => err.code === 'conflict',
      );
      assert.equal(
        execFileSync('git', ['show', ':app.ts'], { cwd: devWt.path, encoding: 'utf8' }),
        'export const v = "B";\n',
        'stale rollback must not overwrite staged blob B',
      );

      // Drift 2 (beyond 200 dirty files): mutate ONLY the 205th dirty file with same-length content
      for (let i = 1; i <= 205; i++) {
        fsSync.writeFileSync(
          path.join(devWt.path, `dirty-${String(i).padStart(3, '0')}.txt`),
          `val-${String(i).padStart(3, '0')}\n`,
          'utf8',
        );
      }
      const manyInfo1 = await k.orchestrator.getTurnCheckpoint({ taskId, turnSeq: turnEv.seq });
      fsSync.writeFileSync(path.join(devWt.path, 'dirty-205.txt'), 'val-999\n', 'utf8');
      await assert.rejects(
        () =>
          k.orchestrator.rollbackTurn({
            taskId,
            turnSeq: turnEv.seq,
            mode: 'restore_files',
            confirmed: true,
            expectedStateToken: manyInfo1.stateToken,
          }),
        (err: { code?: string }) => err.code === 'conflict',
      );
      assert.equal(
        fsSync.readFileSync(path.join(devWt.path, 'dirty-205.txt'), 'utf8'),
        'val-999\n',
        '205th dirty file change must block stale rollback',
      );

      // Re-fetch token -> token changed, and rollback with fresh token succeeds
      const info2 = await k.orchestrator.getTurnCheckpoint({ taskId, turnSeq: turnEv.seq });
      assert.notEqual(info2.stateToken, manyInfo1.stateToken);
      const res = await k.orchestrator.rollbackTurn({
        taskId,
        turnSeq: turnEv.seq,
        mode: 'restore_files',
        confirmed: true,
        expectedStateToken: info2.stateToken,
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
