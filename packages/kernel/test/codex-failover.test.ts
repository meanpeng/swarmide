/** Codex quota runs out and the seats go on with another account (docs/ARCHITECTURE.md, engine boundary). */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { QuotaBlockedGatePayload, TaskId } from '@swarmide/shared';
import type { CodexAdapter } from '../src/adapters/codex';
import type { KernelInstance } from '../src/kernel';
import { ask, boardOf, codexRig, codexTask, currentNumber, rowsOf, seatOf } from './helpers/fake-codex';
import { waitFor } from './helpers/adapters';
import { flush } from './helpers/flow';
import { gitOrThrow } from '../src/worktree/git';

const HOUR = 3_600_000;

test('a seat that runs out goes on with the next account in its own session, without a decision card', async (t) => {
  const { codex, kernel: k } = await codexRig(t, { accounts: { u2: {} } });
  const { taskId, seats } = await codexTask(k, [{ handle: 'dev', access: 'write' }]);
  const dev = seats[0]!;
  ask(k, taskId, dev.id, '先做一步');
  await waitFor(() => codex.openTurns().length === 1, 'first turn');
  const threadId = codex.turns[0]!.threadId;
  codex.finish(codex.turns[0]!);
  await waitFor(() => seatOf(k, taskId, dev.id).runtime === 'idle', 'first turn saved');
  const session = seatOf(k, taskId, dev.id).currentSessionId;

  codex.users.get('u1')!.used = 1;
  ask(k, taskId, dev.id, '继续干活');
  await waitFor(() => codex.openTurns().length === 1, 'turn on the next account');
  const turn = codex.openTurns()[0]!;
  assert.equal(turn.user, 'u2');
  assert.equal(turn.threadId, threadId);
  assert.match(turn.text, /继续干活/);
  assert.equal(seatOf(k, taskId, dev.id).currentSessionId, session);
  assert.equal(currentNumber(k), 2);
  assert.equal(rowsOf(k, taskId, 'quota_blocked').length, 0);
  const [row] = rowsOf(k, taskId, 'account_switched');
  assert.equal(row!.body, 'Codex 账号 1 额度用完，已换到账号 2，继续 @dev');
  assert.equal(k.store.board.deliveriesFor(taskId, k.store.tasks.getTask(taskId)!.leadSeatId, ['pending', 'delivered']).length, 0);
  codex.finish(turn);
  await waitFor(() => codex.alive().every((p) => p.user !== 'u1'), 'processes of the spent account exit');
});

test('three seats running out together change the account once', async (t) => {
  const { codex, kernel: k } = await codexRig(t, { accounts: { u2: {}, u3: {}, u4: {} } });
  const { taskId, seats } = await codexTask(k, [
    { handle: 'a', access: 'write' },
    { handle: 'b', access: 'read' },
    { handle: 'c', access: 'read' },
  ]);
  for (const s of seats) ask(k, taskId, s.id, `活 ${s.handle}`);
  await waitFor(() => codex.openTurns().length === 3, 'three turns');
  codex.users.get('u1')!.used = 1;
  for (const turn of codex.openTurns()) codex.finish(turn, 'quota');
  await waitFor(() => codex.openTurns().length === 3, 'all three go on');
  assert.deepEqual([...new Set(codex.openTurns().map((x) => x.user))], ['u2']);
  assert.equal(currentNumber(k), 2);
  assert.equal(codex.turns.length, 6);
  const rows = rowsOf(k, taskId, 'account_switched');
  assert.deepEqual(rows.flatMap((r) => (r.payload as { seatIds: string[] }).seatIds).sort(), seats.map((s) => s.id).sort());
  for (const r of rows) assert.deepEqual([(r.payload as { toAccount: number }).toAccount], [2]);
});

test('others on the shared server finish their turn; the old process never touches the new login and then exits', async (t) => {
  const { codex, kernel: k } = await codexRig(t, { accounts: { u2: {} } });
  const { taskId, seats } = await codexTask(k, [
    { handle: 'a', access: 'read' },
    { handle: 'b', access: 'read' },
  ]);
  for (const s of seats) ask(k, taskId, s.id, `查 ${s.handle}`);
  await waitFor(() => codex.openTurns().length === 2, 'both run');
  const [hit, other] = codex.openTurns();
  assert.equal(hit!.proc, other!.proc);
  codex.users.get('u1')!.used = 1;
  codex.finish(hit!, 'quota');
  await waitFor(() => codex.openTurns().some((x) => x.user === 'u2'), 'a goes on');
  const moved = codex.openTurns().find((x) => x.user === 'u2')!;
  assert.equal(other!.open, true);
  assert.equal(other!.proc.exited, false);
  assert.notEqual(moved.proc.home, other!.proc.home);
  assert.equal(moved.proc.sqliteHome, other!.proc.sqliteHome);

  const login = fs.readFileSync(moved.proc.loginFile, 'utf8');
  other!.proc.refreshLogin();
  assert.equal(fs.readFileSync(moved.proc.loginFile, 'utf8'), login);
  for (const p of codex.processes) assert.ok(p.user === null || p.home === path.dirname(p.loginFile));

  codex.finish(other!);
  await waitFor(() => other!.proc.exited, 'old process exits after its last turn');
  assert.equal(moved.open, true);
  const b = seats.find((s) => s.id !== seats[0]!.id)!;
  await waitFor(() => seatOf(k, taskId, b.id).runtime === 'idle', 'b saved');
  ask(k, taskId, b.id, '再查');
  await waitFor(() => codex.openTurns().length === 2, 'b runs again');
  assert.equal(codex.openTurns().at(-1)!.user, 'u2');
  assert.equal(codex.openTurns().at(-1)!.threadId, other!.threadId);
});

test('accounts that are spent, unreadable, refused, disabled or signed out are skipped', async (t) => {
  const { codex, kernel: k } = await codexRig(t, {
    accounts: { spent: {}, broken: {}, refused: {}, off: {}, gone: {}, good: {} },
  });
  const byNumber = (n: number) => k.orchestrator.codexAccounts.view().accounts.find((a) => a.number === n)!;
  codex.users.get('spent')!.used = 1;
  codex.users.get('broken')!.reads = 'error';
  codex.users.get('refused')!.allowed = false;
  await k.rpc.call('codexAccounts/update', { accountId: byNumber(5).id, enabled: false });
  codex.users.delete('gone');
  codex.users.get('u1')!.used = 1;
  const { taskId, leadId } = await codexTask(k);
  ask(k, taskId, leadId, '主控干活');
  await waitFor(() => codex.openTurns()[0]?.user === 'good', 'the lead goes on');
  assert.equal(currentNumber(k), 7);
  assert.equal(byNumber(6).needsLogin, true);
  assert.equal(byNumber(3).needsLogin, false);
  assert.equal(byNumber(3).enabled, true);
});

test('with every account spent the card waits for the earliest reset, then the recovered account goes on', async (t) => {
  const { codex, kernel: k } = await codexRig(t, { accounts: { u2: {}, u3: {} } });
  const soon = Date.now() + 1500;
  Object.assign(codex.users.get('u1')!, { used: 1, resetsAt: Date.now() + 5 * HOUR });
  Object.assign(codex.users.get('u2')!, { used: 1, resetsAt: soon });
  Object.assign(codex.users.get('u3')!, { used: 1, resetsAt: Date.now() + 2 * HOUR });
  const { taskId, seats } = await codexTask(k, [
    { handle: 'dev', access: 'write' },
    { handle: 'qa', access: 'read' },
  ]);
  for (const s of seats) ask(k, taskId, s.id, `活 ${s.handle}`);
  await waitFor(() => rowsOf(k, taskId, 'quota_blocked').length === 2, 'cards');
  const used = codex.turns.length;
  assert.equal(used, 2, 'no turn is spent on accounts known to be empty');
  for (const card of rowsOf(k, taskId, 'quota_blocked'))
    assert.ok(Math.abs((card.payload as { resetsAt: number }).resetsAt - soon) < 5, 'earliest reset');
  assert.match(seatOf(k, taskId, seats[0]!.id).statusReason!, /没有可用账号（最早/);
  await waitFor(() => codex.openTurns().length === 2, 'both go on after the reset', 8000);
  assert.deepEqual(
    codex.openTurns().map((x) => x.user),
    ['u2', 'u2'],
  );
  assert.equal(codex.turns.length, used + 2);
  assert.equal(k.store.gates.pendingGates(taskId, ['quota_blocked']).length, 0);
  assert.equal(rowsOf(k, taskId, 'account_switched').length, 1);
});

test('accounts that keep refusing turns are each tried once, then the seat stops with a card', async (t) => {
  const { codex, kernel: k } = await codexRig(t, { accounts: { u2: {}, u3: {} } });
  const { taskId, leadId } = await codexTask(k);
  ask(k, taskId, leadId, '活');
  for (let i = 0; i < 3; i++) {
    await waitFor(() => codex.openTurns().length === 1, `turn ${i + 1}`);
    codex.finish(codex.openTurns()[0]!, 'quota'); // refused although the usage still reads 10 %
  }
  await waitFor(() => rowsOf(k, taskId, 'quota_blocked').length === 1, 'card');
  await flush(100);
  assert.deepEqual(
    codex.turns.map((x) => x.user),
    ['u1', 'u2', 'u3'],
  );
  assert.equal((rowsOf(k, taskId, 'quota_blocked')[0]!.payload as { resetsAt: number | null }).resetsAt, null);
});

test('a crash while the account is being chosen leaves no seat without a retry or a card', async (t) => {
  const { codex, kernel: k, dataDir, root, boot } = await codexRig(t, { accounts: { u2: {} } });
  const { taskId, seats } = await codexTask(k, [{ handle: 'dev', access: 'write' }]);
  codex.users.get('u1')!.used = 1;
  codex.users.get('u2')!.reads = 'hang';
  ask(k, taskId, seats[0]!.id, '关键派工');
  await waitFor(() => seatOf(k, taskId, seats[0]!.id).runtime === 'quota_blocked', 'blocked');
  assert.match(seatOf(k, taskId, seats[0]!.id).statusReason!, /账号 1 额度用完，正在换到其他账号/);
  assert.equal(rowsOf(k, taskId, 'quota_blocked').length, 0);

  // The process dies here: the next start only sees what is on disk.
  const crashed = path.join(root, 'crashed');
  fs.cpSync(dataDir, crashed, { recursive: true, verbatimSymlinks: true });
  await k.close();
  codex.users.get('u2')!.reads = 'ok';
  const next = await boot(crashed);
  await waitFor(() => codex.openTurns().length === 1, 'goes on after the restart');
  assert.equal(codex.openTurns()[0]!.user, 'u2');
  assert.match(codex.openTurns()[0]!.text, /关键派工/);
  assert.equal(rowsOf(next, taskId, 'account_switched').length, 1);
  assert.deepEqual(next.orchestrator.codexAccounts.state().blocked, []);
});

test('a chosen account survives a restart', async (t) => {
  const { codex, kernel: k, boot } = await codexRig(t, { accounts: { u2: {} } });
  const { taskId, leadId } = await codexTask(k);
  await k.rpc.call('codexAccounts/setCurrent', { accountId: k.orchestrator.codexAccounts.view().accounts[1]!.id });
  await k.close();
  const next = await boot();
  assert.equal(currentNumber(next), 2);
  ask(next, taskId, leadId, '重启后');
  await waitFor(() => codex.openTurns().length === 1, 'turn');
  assert.equal(codex.openTurns()[0]!.user, 'u2');
});

for (const change of ['pause', 'archive', 'dismiss', 'model'] as const)
  test(`a seat is not woken when the switch finishes after: ${change}`, async (t) => {
    const { codex, kernel: k } = await codexRig(t, { accounts: { u2: {} } });
    const { taskId, seats } = await codexTask(k, [{ handle: 'dev', access: 'write' }]);
    const dev = seats[0]!;
    codex.users.get('u1')!.used = 1;
    const u2 = codex.users.get('u2')!;
    u2.reads = 'hang';
    ask(k, taskId, dev.id, '活');
    await waitFor(() => seatOf(k, taskId, dev.id).runtime === 'quota_blocked', 'blocked');
    await waitFor(() => !!codex.heldRead('u2'), 'candidate is being read');
    const before = codex.turns.length;

    if (change === 'pause') k.store.tasks.updateTask(taskId, { status: 'paused' }, Date.now());
    else if (change === 'archive') await k.orchestrator.archiveTask(taskId);
    else if (change === 'dismiss') await k.orchestrator.dismissSeat(taskId, dev.id, true);
    else await k.orchestrator.setSeatModel(taskId, dev.id, { backend: 'claude-code', modelId: 'm', effort: null });

    codex.answerRead('u2', 0.01);
    await waitFor(() => currentNumber(k) === 2, 'the account still changes');
    await flush(100);
    assert.equal(codex.turns.length, before);
    assert.equal(rowsOf(k, taskId, 'account_switched').length, 0);
    if (change === 'pause') {
      assert.equal(seatOf(k, taskId, dev.id).runtime, 'quota_blocked');
      k.store.tasks.updateTask(taskId, { status: 'active' }, Date.now());
      await k.orchestrator.renameTask(taskId, '恢复');
      await waitFor(() => codex.openTurns().length === 1, 'goes on once the task is active again');
    } else assert.deepEqual(k.orchestrator.codexAccounts.state().blocked, []);
  });

test('switched off: the ordinary card for this account, and no other account is asked', async (t) => {
  const { codex, kernel: k } = await codexRig(t, { accounts: { u2: {} } });
  await k.rpc.call('codexAccounts/setAutoSwitch', { enabled: false });
  const resetsAt = Date.now() + 2 * HOUR;
  Object.assign(codex.users.get('u1')!, { used: 1, resetsAt });
  await k.rpc.call('quota/refresh', { backend: 'codex' });
  const spawned = codex.processes.length;
  const { taskId, seats } = await codexTask(k, [{ handle: 'dev', access: 'read' }]);
  ask(k, taskId, seats[0]!.id, '活');
  await waitFor(() => rowsOf(k, taskId, 'quota_blocked').length === 1, 'card');
  assert.ok(Math.abs((rowsOf(k, taskId, 'quota_blocked')[0]!.payload as { resetsAt: number }).resetsAt - resetsAt) < 5);
  assert.equal(currentNumber(k), 1);
  assert.equal(codex.processes.slice(spawned).filter((p) => p.user === 'u2').length, 0);

  // Choosing an account by hand still wakes the seat.
  await k.rpc.call('codexAccounts/setCurrent', { accountId: k.orchestrator.codexAccounts.view().accounts[1]!.id });
  await waitFor(() => codex.openTurns().length === 1, 'goes on');
  assert.equal(codex.openTurns()[0]!.user, 'u2');
  assert.equal(k.store.gates.pendingGates(taskId, ['quota_blocked']).length, 0);
});

test('with only the local login nothing changes: one card, no group on the quota', async (t) => {
  const { codex, kernel: k } = await codexRig(t, { local: { used: 1 } });
  const { taskId, leadId } = await codexTask(k);
  ask(k, taskId, leadId, '活');
  await waitFor(() => rowsOf(k, taskId, 'quota_blocked').length === 1, 'card');
  const quotas = await k.rpc.call('quota/refresh', { backend: 'codex' });
  assert.deepEqual(
    quotas.map((q) => [q.group, q.current]),
    [[null, undefined]],
  );

  // Adding an account wakes the seat that was waiting.
  codex.user('u2');
  await k.rpc.call('codexAccounts/login', {});
  codex.completeLogin('u2');
  await waitFor(() => codex.openTurns().length === 1, 'goes on with the new account');
  assert.equal(codex.openTurns()[0]!.user, 'u2');
});

test('the same login added twice counts as one account when choosing', async (t) => {
  const { codex, kernel: k, add } = await codexRig(t);
  await add(k, 'u1'); // same person as the local login
  codex.users.get('u1')!.used = 1;
  const { taskId, leadId } = await codexTask(k);
  ask(k, taskId, leadId, '活');
  await waitFor(() => rowsOf(k, taskId, 'quota_blocked').length === 1, 'card');
  assert.equal(codex.turns.length, 1);
  assert.equal(currentNumber(k), 1);
});

test('no e-mail address on the board, in tool results, notices or stored state', async (t) => {
  const { codex, kernel: k } = await codexRig(t, { accounts: { u2: {} } });
  const events: string[] = [];
  k.orchestrator.onEvent((event, payload) => events.push(JSON.stringify([event, payload])));
  codex.users.get('u1')!.used = 1;
  const { taskId, leadId } = await codexTask(k);
  ask(k, taskId, leadId, '活');
  await waitFor(() => codex.openTurns().length === 1, 'switched');
  const caller = { taskId, seatId: leadId, role: 'lead' as const };
  const resources = await k.orchestrator.handleMcpTool(caller, 'check_resources', {});
  const read = await k.orchestrator.handleMcpTool(caller, 'board_read', { includeSystem: true });
  const all = [events.join(), JSON.stringify([resources, read, boardOf(k, taskId), k.orchestrator.codexAccounts.state()])].join();
  assert.doesNotMatch(all, /example\.com/);
  const pools = (resources as { backends: { backend: string; pools: { group: string; current?: boolean }[] }[] }).backends.find(
    (b) => b.backend === 'codex',
  )!.pools;
  assert.deepEqual(
    pools.map((p) => [p.group, p.current ?? false]),
    [
      ['账号 1 · Plus', false],
      ['账号 2 · Plus', true],
    ],
  );
  assert.match(JSON.stringify(await k.rpc.call('codexAccounts/get', {})), /u2@example\.com/);
});

const cards = (k: KernelInstance, taskId: TaskId) => rowsOf(k, taskId, 'quota_blocked').map((e) => e.payload as QuotaBlockedGatePayload);
const setStatus = (k: KernelInstance, taskId: TaskId, status: 'active' | 'paused') => {
  k.store.tasks.updateTask(taskId, { status }, Date.now());
  return k.orchestrator.renameTask(taskId, status); // emits task/updated, as every status change does
};
const copyOf = (dataDir: string, root: string, name: string) => {
  const dir = path.join(root, name);
  fs.cpSync(dataDir, dir, { recursive: true, verbatimSymlinks: true });
  return dir;
};

test('a paused task is not resumed by a quota reset, only by the user', async (t) => {
  const { codex, kernel: k } = await codexRig(t, { accounts: { u2: {} } });
  Object.assign(codex.users.get('u1')!, { used: 1, resetsAt: Date.now() + 5 * HOUR });
  Object.assign(codex.users.get('u2')!, { used: 1, resetsAt: Date.now() + 600 });
  const { taskId, leadId } = await codexTask(k);
  ask(k, taskId, leadId, '活');
  await waitFor(() => cards(k, taskId).length === 1, 'card');
  const turns = codex.turns.length;
  await setStatus(k, taskId, 'paused');
  await flush(900);
  assert.equal(k.store.tasks.getTask(taskId)!.status, 'paused');
  assert.equal(seatOf(k, taskId, leadId).runtime, 'quota_blocked');
  assert.equal(codex.turns.length, turns);
  await setStatus(k, taskId, 'active');
  await waitFor(() => codex.openTurns().length === 1, 'goes on after the user resumed the task');
  assert.equal(codex.openTurns()[0]!.user, 'u2');
});

test('pausing while the due retry picks an account keeps the retry for later', async (t) => {
  const { codex, kernel: k } = await codexRig(t, { accounts: { u2: {} } });
  Object.assign(codex.users.get('u1')!, { used: 1, resetsAt: Date.now() + 5 * HOUR });
  const u2 = Object.assign(codex.users.get('u2')!, { used: 1, resetsAt: Date.now() + 600 });
  const { taskId, leadId } = await codexTask(k);
  ask(k, taskId, leadId, '活');
  await waitFor(() => cards(k, taskId).length === 1, 'card');
  u2.reads = 'hang';
  await waitFor(() => !!codex.heldRead('u2'), 'the due retry reads account 2');
  await setStatus(k, taskId, 'paused');
  codex.answerRead('u2', 0);
  await waitFor(() => currentNumber(k) === 2, 'account changes');
  await flush(50);
  assert.equal(k.store.tasks.getTask(taskId)!.status, 'paused');
  assert.equal(codex.openTurns().length, 0);
  await setStatus(k, taskId, 'active');
  await waitFor(() => codex.openTurns().length === 1, 'goes on');
});

test('a crash during a due retry of a card already answered with "wait" keeps the retry', async (t) => {
  const { codex, kernel: k, dataDir, root, boot } = await codexRig(t, { accounts: { u2: {} } });
  Object.assign(codex.users.get('u1')!, { used: 1, resetsAt: Date.now() + 5 * HOUR });
  const u2 = Object.assign(codex.users.get('u2')!, { used: 1, resetsAt: Date.now() + 700 });
  const { taskId, leadId } = await codexTask(k);
  ask(k, taskId, leadId, '关键派工');
  await waitFor(() => cards(k, taskId).length === 1, 'card');
  k.orchestrator.decideQuotaBlocked({ taskId, gateSeq: rowsOf(k, taskId, 'quota_blocked')[0]!.seq, decision: 'wait' });
  u2.reads = 'hang';
  await waitFor(() => !!codex.heldRead('u2'), 'retry in progress');
  const picking = copyOf(dataDir, root, 'picking');
  // The last moment before the mail is queued again.
  let requeuing = '';
  const requeue = k.store.board.setDeliveryState.bind(k.store.board);
  t.mock.method(k.store.board, 'setDeliveryState', (...args: Parameters<typeof requeue>) => {
    if (args[3] === 'pending' && !requeuing) requeuing = copyOf(dataDir, root, 'requeuing');
    return requeue(...args);
  });
  codex.answerRead('u2', 0);
  await waitFor(() => requeuing !== '', 'mail queued again');
  await k.close();
  u2.reads = 'ok';
  for (const dir of [picking, requeuing]) {
    const before = codex.turns.length;
    const next = await boot(dir);
    await waitFor(() => codex.turns.slice(before).some((x) => x.open), `goes on from ${path.basename(dir)}`);
    assert.match(codex.turns.at(-1)!.text, /关键派工/);
    await next.close();
  }
});

test('a crash after the retry was stored but before the mail went out still delivers it', async (t) => {
  const { codex, kernel: k, dataDir, root, boot } = await codexRig(t, { accounts: { u2: {} } });
  codex.users.get('u1')!.used = 1;
  const { taskId, leadId } = await codexTask(k);
  const copies: string[] = [];
  const append = k.store.board.appendEvent.bind(k.store.board);
  t.mock.method(k.store.board, 'appendEvent', (...args: Parameters<typeof append>) => {
    // Posted after the seat left the list and before the queue is asked to run.
    if ((args[0].payload as { type?: string } | null)?.type === 'account_switched') copies.push(copyOf(dataDir, root, 'forgotten'));
    return append(...args);
  });
  const { codexAccounts } = k.orchestrator;
  const quietly = codexAccounts.changeQuietly.bind(codexAccounts);
  t.mock.method(codexAccounts, 'changeQuietly', (...args: Parameters<typeof quietly>) => {
    if (seatOf(k, taskId, leadId).runtime === 'idle' && codexAccounts.state().blocked.length) copies.push(copyOf(dataDir, root, 'listed'));
    return quietly(...args);
  });
  ask(k, taskId, leadId, '关键派工');
  await waitFor(() => codex.openTurns().length === 1, 'switched');
  assert.deepEqual(
    copies.map((c) => path.basename(c)),
    ['listed', 'forgotten'],
  );
  await k.close();
  for (const dir of copies) {
    const before = codex.turns.length;
    const next = await boot(dir);
    await waitFor(() => codex.turns.length > before, `delivered after a crash at "${path.basename(dir)}"`);
    await flush(50);
    assert.equal(codex.turns.length, before + 1, 'exactly once');
    assert.match(codex.turns.at(-1)!.text, /关键派工/);
    await next.close();
  }
});

test('an account that recovers while the others are read is used at once', async (t) => {
  const { codex, kernel: k } = await codexRig(t, { accounts: { u2: {}, u3: {} } });
  Object.assign(codex.users.get('u1')!, { used: 1, resetsAt: Date.now() + 700 });
  codex.users.get('u2')!.reads = 'hang';
  Object.assign(codex.users.get('u3')!, { used: 1, resetsAt: Date.now() + 5 * HOUR });
  const { taskId, leadId } = await codexTask(k);
  ask(k, taskId, leadId, '活');
  await waitFor(() => !!codex.heldRead('u2'), 'account 2 is read');
  await flush(800);
  codex.answerRead('u2', null);
  await waitFor(() => codex.openTurns().length === 1, 'account 1 goes on');
  assert.equal(codex.openTurns()[0]!.user, 'u1');
  assert.equal(cards(k, taskId).length, 0);
});

for (const answer of ['pending', 'wait'] as const)
  test(`a waiting card follows an earlier reset found later: ${answer}`, async (t) => {
    const { codex, kernel: k, add } = await codexRig(t, { accounts: { u2: {} } });
    for (const u of ['u1', 'u2']) Object.assign(codex.users.get(u)!, { used: 1, resetsAt: Date.now() + HOUR });
    const { taskId, leadId } = await codexTask(k);
    ask(k, taskId, leadId, '活');
    await waitFor(() => cards(k, taskId).length === 1, 'card');
    if (answer === 'wait')
      k.orchestrator.decideQuotaBlocked({ taskId, gateSeq: rowsOf(k, taskId, 'quota_blocked')[0]!.seq, decision: 'wait' });
    const soon = Date.now() + 1200;
    codex.user('u3', { used: 1, resetsAt: soon });
    await add(k, 'u3');
    await waitFor(() => Math.abs((cards(k, taskId)[0]!.resetsAt ?? 0) - soon) < 5, 'card moved');
    assert.equal(cards(k, taskId).length, 1);
    await waitFor(() => codex.openTurns().length === 1, 'goes on at the new time');
    assert.equal(codex.openTurns()[0]!.user, 'u3');
  });

test('switching it off while an account is being read stops the switch', async (t) => {
  const { codex, kernel: k } = await codexRig(t, { accounts: { u2: {} } });
  const resetsAt = Date.now() + 2 * HOUR;
  Object.assign(codex.users.get('u1')!, { used: 1, resetsAt });
  codex.users.get('u2')!.reads = 'hang';
  const { taskId, leadId } = await codexTask(k);
  ask(k, taskId, leadId, '活');
  await waitFor(() => !!codex.heldRead('u2'), 'account 2 is read');
  await k.rpc.call('codexAccounts/setAutoSwitch', { enabled: false });
  codex.answerRead('u2', 0);
  await waitFor(() => cards(k, taskId).length === 1, 'ordinary card');
  assert.equal(currentNumber(k), 1);
  assert.ok(Math.abs(cards(k, taskId)[0]!.resetsAt! - resetsAt) < 5);
  assert.equal(codex.openTurns().length, 0);
});

test('switching it off while a due retry reads an account keeps the current one', async (t) => {
  const { codex, kernel: k } = await codexRig(t, { accounts: { u2: {} } });
  Object.assign(codex.users.get('u1')!, { used: 1, resetsAt: Date.now() + 2 * HOUR });
  const u2 = Object.assign(codex.users.get('u2')!, { used: 1, resetsAt: Date.now() + 600 });
  const { taskId, leadId } = await codexTask(k);
  ask(k, taskId, leadId, '活');
  await waitFor(() => cards(k, taskId).length === 1, 'card');
  u2.reads = 'hang';
  await waitFor(() => !!codex.heldRead('u2'), 'the due retry reads account 2');
  await k.rpc.call('codexAccounts/setAutoSwitch', { enabled: false });
  codex.answerRead('u2', 0);
  await flush(200);
  assert.equal(currentNumber(k), 1);
  assert.deepEqual([...new Set(codex.turns.map((x) => x.user))], ['u1']);
});

test('a sparse live update keeps the window it leaves out', async (t) => {
  const { codex, kernel: k, boot } = await codexRig(t, { accounts: { u2: {} } });
  const { taskId, leadId } = await codexTask(k);
  const windowsAfterPush = async (kernel: KernelInstance, used: number) => {
    const turn = codex.openTurns()[0]!;
    const primary = { usedPercent: used, windowDurationMins: 300, resetsAt: Date.now() / 1000 + 60 };
    turn.proc.push({ method: 'account/rateLimits/updated', params: { rateLimits: { primary, planType: null } } });
    const own = () => kernel.orchestrator.codexAccounts.view().accounts[0]!.quota!;
    await waitFor(() => own().windows.some((w) => w.usedFraction === used / 100), 'update stored');
    return own().windows.map((w) => [w.name, w.usedFraction]);
  };
  await k.rpc.call('quota/refresh', { backend: 'codex' });
  ask(k, taskId, leadId, '活');
  await waitFor(() => codex.openTurns().length === 1, 'turn');
  assert.deepEqual(await windowsAfterPush(k, 42), [
    ['primary', 0.42],
    ['secondary', 0.05],
  ]);
  codex.finish(codex.openTurns()[0]!);
  await waitFor(() => seatOf(k, taskId, leadId).runtime === 'idle', 'saved');
  await k.close();
  // After a restart the engine has read nothing yet; the stored reading fills in.
  const next = await boot();
  ask(next, taskId, leadId, '再来');
  await waitFor(() => codex.openTurns().length === 1, 'turn');
  assert.deepEqual(await windowsAfterPush(next, 43), [
    ['primary', 0.43],
    ['secondary', 0.05],
  ]);
});

for (const own of ['known', 'unknown'] as const)
  test(`an account first found spent recovers while another is read; own reset ${own}`, async (t) => {
    const { codex, kernel: k } = await codexRig(t, { accounts: { u2: {}, u3: {} } });
    const u1 = codex.users.get('u1')!;
    if (own === 'known') Object.assign(u1, { used: 1, resetsAt: Date.now() + HOUR });
    const { taskId, leadId } = await codexTask(k);
    ask(k, taskId, leadId, '活');
    if (own === 'unknown') {
      await waitFor(() => codex.openTurns().length === 1, 'first turn');
      Object.assign(codex.users.get('u2')!, { used: 1, resetsAt: Date.now() + 700 });
      codex.users.get('u3')!.reads = 'hang';
      codex.finish(codex.openTurns()[0]!, 'quota'); // refused while the usage still reads 10 %
    }
    if (own === 'known') {
      Object.assign(codex.users.get('u2')!, { used: 1, resetsAt: Date.now() + 700 });
      codex.users.get('u3')!.reads = 'hang';
    }
    await waitFor(() => !!codex.heldRead('u3'), 'account 3 is read');
    await flush(850);
    codex.answerRead('u3', null);
    await waitFor(() => codex.openTurns().length === 1, 'account 2 goes on');
    assert.equal(codex.openTurns()[0]!.user, 'u2');
    assert.equal(cards(k, taskId).length, 0);
  });

test('a slow start on the shared process does not hold up choosing another account', async (t) => {
  const { codex, kernel: k } = await codexRig(t, { accounts: { u2: { reads: 'error' }, u3: {} } });
  const { taskId, seats } = await codexTask(k, [{ handle: 'qa', access: 'read' }]);
  ask(k, taskId, seats[0]!.id, '活');
  await waitFor(() => codex.openTurns().length === 1, 'first turn');
  let release!: () => void;
  // Another seat's thread/resume or turn/start holds this lock for as long as the engine takes to answer.
  const held = (k.adapters.codex as CodexAdapter)['servers'].locks.run('shared', () => new Promise<void>((resolve) => (release = resolve)));
  codex.users.get('u1')!.used = 1;
  codex.finish(codex.openTurns()[0]!, 'quota');
  await waitFor(() => currentNumber(k) === 3, 'account chosen while the lock is held');
  assert.equal(cards(k, taskId).length, 0);
  release();
  await held;
  await waitFor(() => codex.openTurns().length === 1, 'goes on');
  assert.equal(codex.openTurns()[0]!.user, 'u3');
});

for (const how of ['quota', 'error', 'interrupted', 'ok'] as const)
  test(`a compaction ending (${how}) while a seat waits for another account does not lose the switch`, async (t) => {
    const { codex, kernel: k } = await codexRig(t, { accounts: { u2: {} } });
    const { taskId, seats } = await codexTask(k, [{ handle: 'dev', access: 'write' }]);
    const dev = seats[0]!.id;
    ask(k, taskId, dev, '先做一步');
    await waitFor(() => codex.openTurns().length === 1, 'first turn');
    codex.finish(codex.openTurns()[0]!);
    await waitFor(() => seatOf(k, taskId, dev).runtime === 'idle', 'saved');
    codex.users.get('u1')!.used = 1;
    codex.users.get('u2')!.reads = 'hang';
    ask(k, taskId, dev, '关键派工');
    await waitFor(() => !!codex.heldRead('u2'), 'blocked, account 2 is read');
    await k.orchestrator.compactSession(taskId, dev);
    await waitFor(() => codex.compactions.length === 1, 'compacting');
    codex.finish(codex.compactions[0]!, how);
    await waitFor(() => k.orchestrator.getTaskSnapshot(taskId).activity.compacting[dev] === undefined, 'compaction over');
    assert.equal(seatOf(k, taskId, dev).runtime, 'quota_blocked');
    codex.answerRead('u2', 0);
    await waitFor(() => codex.openTurns().length === 1, 'goes on with account 2');
    assert.equal(codex.openTurns()[0]!.user, 'u2');
    assert.match(codex.openTurns()[0]!.text, /关键派工/);
    assert.equal(cards(k, taskId).length, 0);
  });

/** Puts a `git` in front of the real one that holds the kernel's work tree summary (`status --porcelain`) on request. */
async function holdableSummary(t: TestContext, root: string) {
  const bin = path.join(root, 'bin');
  const held = path.join(root, 'summary-held');
  const real = (process.env.PATH ?? '')
    .split(':')
    .map((d) => path.join(d, 'git'))
    .find((f) => fs.existsSync(f))!;
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, 'git'),
    `#!/bin/sh\nif [ "$*" = "status --porcelain" ]; then while [ -e "${held}" ]; do sleep 0.02; done; fi\nexec "${real}" "$@"\n`,
    { mode: 0o755 },
  );
  const before = process.env.PATH;
  process.env.PATH = `${bin}:${before}`;
  t.after(() => {
    process.env.PATH = before;
  });
  const projectDir = path.join(root, 'project');
  fs.mkdirSync(projectDir);
  await gitOrThrow(projectDir, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(projectDir, 'a.txt'), 'a\n');
  await gitOrThrow(projectDir, ['add', '.']);
  await gitOrThrow(projectDir, ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-m', 'init']);
  return { projectDir, hold: () => fs.writeFileSync(held, ''), release: () => fs.rmSync(held, { force: true }) };
}

for (const start of ['blocked', 'idle'] as const)
  for (const first of ['new turn', 'summary'] as const)
    test(`a compaction that ran out never ends a turn started after it: seat ${start}, ${first} first`, async (t) => {
      const { codex, kernel: k, root } = await codexRig(t, { accounts: { u2: {} } });
      const summary = await holdableSummary(t, root);
      const { taskId, seats } = await codexTask(k, [{ handle: 'dev', access: 'write' }], summary.projectDir);
      const dev = seats[0]!.id;
      ask(k, taskId, dev, '先做一步');
      await waitFor(() => codex.openTurns().length === 1, 'first turn');
      codex.finish(codex.openTurns()[0]!);
      await waitFor(() => seatOf(k, taskId, dev).runtime === 'idle', 'saved');
      assert.ok(k.store.runtime.worktree(taskId, dev)?.path);

      if (start === 'blocked') {
        codex.users.get('u1')!.used = 1;
        codex.users.get('u2')!.reads = 'hang';
        ask(k, taskId, dev, '关键派工');
        await waitFor(() => !!codex.heldRead('u2'), 'blocked, account 2 is read');
      }
      await k.orchestrator.compactSession(taskId, dev);
      await waitFor(() => codex.compactions.length === 1, 'compacting');
      summary.hold();
      codex.finish(codex.compactions[0]!, 'quota');
      await waitFor(() => k.orchestrator.getTaskSnapshot(taskId).activity.compacting[dev] === undefined, 'compaction over');
      if (first === 'summary') {
        summary.release();
        await flush(150);
      }
      if (start === 'blocked') codex.answerRead('u2', 0);
      else ask(k, taskId, dev, '关键派工');
      await waitFor(() => codex.openTurns().length === 1, 'the assigned turn runs');
      const turn = codex.openTurns()[0]!;
      summary.release();
      await flush(200);

      assert.equal(seatOf(k, taskId, dev).runtime, 'running');
      codex.finish(turn);
      await waitFor(() => seatOf(k, taskId, dev).runtime === 'idle', 'ends normally');
      assert.equal(codex.turns.filter((x) => x.text.includes('关键派工') && x.user === turn.user).length, 1);
      assert.equal(codex.openTurns().length, 0);
      const { seq } = boardOf(k, taskId).find((e) => e.body === '关键派工')!;
      const delivery = k.store.board
        .deliveriesFor(taskId, dev, ['consumed', 'failed', 'pending', 'delivered'])
        .filter((d) => d.seq === seq);
      assert.deepEqual(
        delivery.map((d) => d.state),
        ['consumed'],
      );
      assert.equal(cards(k, taskId).length, 0);
      assert.equal(k.orchestrator.codexAccounts.isCurrentSpent(), false);
    });
