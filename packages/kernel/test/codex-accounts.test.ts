/** Adding, signing in, ordering and removing Codex accounts; where their logins live and who can read them. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { isCredentialPath, type CodexAccountView } from '@swarmide/shared';
import { agyHomeProfile } from '../src/adapters/agy-home';
import { buildCodexThreadConfig } from '../src/adapters/codex-launch';
import { buildClaudeReadOnlySettings, buildClaudeSandboxSettings } from '../src/adapters/claude-sandbox';
import type { CodexAdapter } from '../src/adapters/codex';
import { commandSandboxProfile } from '../src/orchestrator/command-runner';
import type { KernelInstance } from '../src/kernel';
import { kernelProtectedPaths, sandboxDenyRead } from '../src/util/deny-read';
import { ask, codexRig, codexTask, currentNumber, rowsOf, seatOf } from './helpers/fake-codex';
import { waitFor } from './helpers/adapters';

const accounts = (k: KernelInstance): CodexAccountView[] => k.orchestrator.codexAccounts.view().accounts;
const numbers = (k: KernelInstance) => accounts(k).map((a) => a.number);
const settled = (k: KernelInstance) => waitFor(() => k.orchestrator.codexAccounts.view().login === null, 'sign-in ends');
const homesIn = (dataDir: string) => {
  const dir = path.join(dataDir, 'codex-accounts');
  return fs.existsSync(dir) ? fs.readdirSync(dir).map((h) => path.join(dir, h)) : [];
};
const hasLogin = (home: string) => fs.existsSync(path.join(home, 'auth.json'));

test('an added account has a private home with its own login and shares the sessions', async (t) => {
  const { codex, kernel: k, dataDir, userHome, localLogin } = await codexRig(t);
  const config = 'cli_auth_credentials_store = "keyring"\nmodel = "gpt"\n[mcp_servers.x]\ncommand = "x"\n';
  fs.writeFileSync(path.join(userHome, 'config.toml'), config);
  const tree = () => fs.readdirSync(userHome).map((f) => [f, fs.readFileSync(path.join(userHome, f), 'utf8')]);
  const before = tree();
  await k.rpc.call('quota/refresh', { backend: 'codex' });
  codex.user('u2', { plan: 'pro' });
  const { authUrl } = await k.rpc.call('codexAccounts/login', {});
  assert.equal(new URL(authUrl).hostname, 'auth.openai.com');
  assert.equal(k.orchestrator.codexAccounts.view().login?.accountId, null);
  await assert.rejects(k.rpc.call('codexAccounts/login', {}), /已有一个登录正在进行/);
  codex.completeLogin('u2');
  await settled(k);
  const added = accounts(k)[1]!;
  assert.deepEqual([added.number, added.email, added.plan, added.current, added.needsLogin], [2, 'u2@example.com', 'pro', false, false]);
  assert.equal(added.quota?.group, '账号 2 · Pro');

  const [home] = homesIn(dataDir);
  assert.equal(fs.statSync(home!).mode & 0o777, 0o700);
  assert.equal(fs.lstatSync(path.join(home!, 'auth.json')).isSymbolicLink(), false);
  for (const name of ['sessions', 'archived_sessions'])
    assert.equal(fs.readlinkSync(path.join(home!, name)), path.join(dataDir, 'codex-home', name));
  const copied = fs.readFileSync(path.join(home!, 'config.toml'), 'utf8');
  assert.match(copied, /^cli_auth_credentials_store = "file"\nmodel = "gpt"/);
  assert.doesNotMatch(copied, /keyring/);
  for (const p of codex.processes) assert.equal(p.sqliteHome, path.join(dataDir, 'codex-home'));
  assert.deepEqual(tree(), before, "the user's own Codex directory is untouched");
  assert.equal(fs.readlinkSync(path.join(dataDir, 'codex-home', 'auth.json')), localLogin);
});

test('a cancelled, refused, timed-out or misdirected sign-in leaves nothing behind', async (t) => {
  const { codex, kernel: k, dataDir } = await codexRig(t);
  await k.rpc.call('codexAccounts/login', {});
  assert.equal(homesIn(dataDir).length, 1);
  await k.rpc.call('codexAccounts/cancelLogin', {});
  await settled(k);
  assert.match(k.orchestrator.codexAccounts.view().loginResult!.message, /取消/);
  assert.ok(codex.processes.some((p) => p.calls.includes('account/login/cancel')));

  await k.rpc.call('codexAccounts/login', {});
  codex.completeLogin(null);
  await settled(k);
  assert.equal(k.orchestrator.codexAccounts.view().loginResult!.ok, false);

  const flow = await k.adapters.codex.accounts!.startLogin('00000000000000aa', 30);
  assert.deepEqual(await flow.completed, { ok: false, reason: 'timeout' });

  for (const url of ['http://auth.openai.com/x', 'https://openai.com.evil.test/x', 'https://evilopenai.com/x', 'file:///etc/passwd', 'x']) {
    codex.authUrl = url;
    await assert.rejects(k.rpc.call('codexAccounts/login', {}), /不是 OpenAI/, url);
  }
  assert.deepEqual(homesIn(dataDir), []);
  assert.deepEqual(numbers(k), [1]);
  assert.equal(codex.alive().filter((p) => p.home.includes('codex-accounts')).length, 0);
});

test('signing in again updates the account instead of adding one, in a fresh home', async (t) => {
  const { codex, kernel: k, dataDir, add } = await codexRig(t, { accounts: { u2: {}, u3: {} } });
  const before = homesIn(dataDir);
  await k.rpc.call('codexAccounts/login', {});
  codex.completeLogin('u2');
  await settled(k);
  assert.deepEqual(numbers(k), [1, 2, 3]);
  assert.match(k.orchestrator.codexAccounts.view().loginResult!.message, /已更新账号 2/);
  await waitFor(() => homesIn(dataDir).filter(hasLogin).length === 2, 'the replaced login is deleted');
  assert.equal(homesIn(dataDir).length, before.length + 1, 'the old directory stays');

  // Asked for account 3, signed in as somebody new: account 3 keeps its own login.
  codex.user('u4');
  await k.rpc.call('codexAccounts/login', { accountId: accounts(k)[2]!.id });
  codex.completeLogin('u4');
  await settled(k);
  assert.deepEqual(numbers(k), [1, 2, 3, 4]);
  assert.match(k.orchestrator.codexAccounts.view().loginResult!.message, /另存为账号 4/);
  await assert.rejects(k.rpc.call('codexAccounts/login', { accountId: 'local' }), /codex login/);

  // The same person in a team workspace has a quota of their own.
  codex.users.set('u2', { ...codex.users.get('u2')!, plan: 'team', workspace: 'Lab' });
  await add(k, 'u2');
  assert.deepEqual(numbers(k), [1, 2, 3, 4, 5]);
});

test('numbers stay with the account when the list is reordered, and removed numbers are not reused', async (t) => {
  const { codex, kernel: k, add } = await codexRig(t, { accounts: { u2: {}, u3: {} } });
  const [, second, third] = accounts(k);
  await k.rpc.call('codexAccounts/update', { accountId: third!.id, move: 'up' });
  assert.deepEqual(numbers(k), [1, 3, 2]);
  await k.rpc.call('codexAccounts/update', { accountId: third!.id, move: 'up' });
  await k.rpc.call('codexAccounts/update', { accountId: third!.id, move: 'up' });
  assert.deepEqual(numbers(k), [3, 1, 2]);
  await k.rpc.call('codexAccounts/remove', { accountId: second!.id });
  codex.user('u4');
  await add(k, 'u4');
  assert.deepEqual(numbers(k), [3, 1, 4]);
});

test('disabling moves off the current account and never leaves none', async (t) => {
  const { kernel: k } = await codexRig(t, { accounts: { u2: {} } });
  await k.rpc.call('codexAccounts/update', { accountId: 'local', enabled: false });
  assert.equal(currentNumber(k), 2);
  await assert.rejects(k.rpc.call('codexAccounts/update', { accountId: accounts(k)[1]!.id, enabled: false }), /至少要保留一个/);
  await assert.rejects(k.rpc.call('codexAccounts/setCurrent', { accountId: 'local' }), /已停用/);
  await assert.rejects(k.rpc.call('codexAccounts/remove', { accountId: 'local' }), /不能移除/);
  await assert.rejects(k.rpc.call('codexAccounts/remove', { accountId: 'nope' }), /没有这个/);
});

test('a removed account is signed out and its sessions go on elsewhere', async (t) => {
  const { codex, kernel: k, dataDir } = await codexRig(t, { accounts: { u2: {} } });
  const added = accounts(k)[1]!;
  await k.rpc.call('codexAccounts/setCurrent', { accountId: added.id });
  const { taskId, leadId } = await codexTask(k);
  ask(k, taskId, leadId, '第一步');
  await waitFor(() => codex.openTurns().length === 1, 'turn on account 2');
  const turn = codex.openTurns()[0]!;
  assert.equal(turn.user, 'u2');
  await assert.rejects(k.rpc.call('codexAccounts/remove', { accountId: added.id }), /还有回合在运行/);
  codex.finish(turn);
  await waitFor(() => seatOf(k, taskId, leadId).runtime === 'idle', 'saved');
  await k.rpc.call('codexAccounts/remove', { accountId: added.id });
  assert.deepEqual(codex.signedOut, ['u2']);
  const [home] = homesIn(dataDir);
  assert.equal(hasLogin(home!), false);
  assert.ok(fs.existsSync(path.join(home!, 'sessions')), 'paths stored sessions refer to still resolve');
  assert.equal(currentNumber(k), 1);
  ask(k, taskId, leadId, '第二步');
  await waitFor(() => codex.openTurns().length === 1, 'goes on');
  assert.deepEqual([codex.openTurns()[0]!.user, codex.openTurns()[0]!.threadId], ['u1', turn.threadId]);
  assert.ok(!codex.signedOut.includes('u1'));
});

test('startup deletes only the logins this database left behind', async (t) => {
  const { kernel: k, dataDir, boot } = await codexRig(t, { accounts: { u2: {} } });
  const leave = (id: string) => {
    const home = path.join(dataDir, 'codex-accounts', id);
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, 'auth.json'), '{}');
    return home;
  };
  const abandoned = leave('00000000000000ff');
  const foreign = leave('00000000000000ee');
  k.orchestrator.codexAccounts.changeQuietly((s) => {
    s.ownedHomes.push('00000000000000ff');
  });
  await k.close();
  const next = await boot();
  assert.equal(hasLogin(abandoned), false);
  assert.equal(hasLogin(foreign), true);
  assert.equal(homesIn(dataDir).filter(hasLogin).length, 2);
  assert.equal(next.orchestrator.codexAccounts.state().ownedHomes.length, 1);
});

test('another database on the same data directory leaves the accounts alone', async (t) => {
  const { kernel: k, dataDir, boot } = await codexRig(t, { accounts: { u2: {}, u3: {} } });
  await k.close();
  const other = await boot(dataDir, ':memory:');
  assert.deepEqual(numbers(other), [1]);
  assert.equal(homesIn(dataDir).filter(hasLogin).length, 2);
  await other.close();
  const again = await boot();
  assert.deepEqual(numbers(again), [1, 2, 3]);
});

test('a usage read never answers for one account from the process of another', async (t) => {
  const { kernel: k } = await codexRig(t, { accounts: { u2: {} } });
  const adapter = k.adapters.codex as CodexAdapter;
  let release!: () => void;
  const held = adapter['servers'].locks.run('shared', () => new Promise<void>((resolve) => (release = resolve)));
  await new Promise((resolve) => setImmediate(resolve));
  const read = adapter.accounts!.read('local', 5000);
  adapter.accounts!.activate(k.orchestrator.codexAccounts.state().accounts[1]!.home);
  release();
  await held;
  const reading = await read;
  assert.equal(reading.status === 'ok' && reading.email, 'u1@example.com');
});

/** Holds the shared process's lock, as a slow turn start does. */
async function holdShared(k: KernelInstance): Promise<() => Promise<void>> {
  let release!: () => void;
  const held = (k.adapters.codex as CodexAdapter)['servers'].locks.run('shared', () => new Promise<void>((resolve) => (release = resolve)));
  await new Promise((resolve) => setImmediate(resolve));
  return async () => {
    release();
    await held;
    await new Promise((resolve) => setTimeout(resolve, 30));
  };
}

test('a read that timed out waiting starts no process later', async (t) => {
  const { codex, kernel: k } = await codexRig(t);
  const release = await holdShared(k);
  const before = codex.processes.length;
  assert.equal((await k.adapters.codex.accounts!.read('local', 30)).status, 'failed');
  await release();
  assert.equal(codex.processes.length, before);
});

for (const how of ['removed', 'signed in again'] as const)
  test(`a read still waiting when its account is ${how} cannot bring the old login back`, async (t) => {
    const { codex, kernel: k, dataDir } = await codexRig(t, { accounts: { u2: {} } });
    const added = accounts(k)[1]!;
    const { home } = k.orchestrator.codexAccounts.state().accounts[1]!;
    await k.rpc.call('codexAccounts/setCurrent', { accountId: added.id });
    const release = await holdShared(k);
    const read = k.adapters.codex.accounts!.read(home, 5000); // queued for the lock while account 2 is in use
    await k.rpc.call('codexAccounts/setCurrent', { accountId: 'local' });
    if (how === 'removed') await k.rpc.call('codexAccounts/remove', { accountId: added.id });
    else {
      await k.rpc.call('codexAccounts/login', { accountId: added.id });
      codex.completeLogin('u2');
      await settled(k);
    }
    const directory = path.join(dataDir, 'codex-accounts', home);
    await waitFor(() => !hasLogin(directory), 'old login deleted');
    const before = codex.processes.length;
    await release();
    assert.equal((await read).status, 'failed');
    assert.equal(codex.processes.slice(before).filter((p) => p.home === directory).length, 0);
    assert.equal(codex.alive().filter((p) => p.home === directory).length, 0);
    assert.equal(hasLogin(directory), false);
    assert.deepEqual(codex.signedOut, how === 'removed' ? ['u2'] : []);
  });

test('removing an account ends a read already running on it before the login is deleted', async (t) => {
  const { codex, kernel: k, dataDir } = await codexRig(t, { accounts: { u2: {} } });
  codex.users.get('u2')!.reads = 'hang';
  const { home } = k.orchestrator.codexAccounts.state().accounts[1]!;
  const read = k.adapters.codex.accounts!.read(home, 5000);
  await waitFor(() => !!codex.heldRead('u2'), 'reading');
  const reader = codex.heldRead('u2')!;
  await k.rpc.call('codexAccounts/remove', { accountId: accounts(k)[1]!.id });
  assert.equal(reader.exited, true);
  const reading = await read;
  assert.ok(reading.status !== 'ok' || reading.quota === null);
  assert.equal(hasLogin(path.join(dataDir, 'codex-accounts', home)), false);
});

test('a session whose first turn is refused at once starts over on the next account', async (t) => {
  const { codex, kernel: k } = await codexRig(t, { accounts: { u2: {} } });
  const handle = codex.handle.bind(codex);
  codex.handle = (proc, method, params) => {
    if (method === 'turn/start' && proc.user === 'u1') throw new Error('usage limit reached');
    return handle(proc, method, params);
  };
  const { taskId, leadId } = await codexTask(k);
  ask(k, taskId, leadId, '活');
  await waitFor(() => codex.openTurns().length === 1, 'runs on account 2');
  assert.equal(codex.openTurns()[0]!.user, 'u2');
  assert.equal(rowsOf(k, taskId, 'quota_blocked').length, 0);
  const session = k.store.runtime.getSession(seatOf(k, taskId, leadId).currentSessionId!)!;
  assert.equal(session.nativeId, codex.openTurns()[0]!.threadId);
});

test('no sandbox can read the account directory', () => {
  const dir = '/data/codex-accounts';
  const extra = kernelProtectedPaths('/data');
  assert.ok(extra.includes(dir));
  assert.ok(sandboxDenyRead(extra).includes(dir), 'kernel-run commands and environment setup');
  const codex = buildCodexThreadConfig({
    mcpServers: [],
    trimUserExtensions: true,
    userMcpServers: [],
    keepMcpServers: [],
    addDirs: [],
    profile: 'workspace',
    denyRead: extra,
  });
  const readOnlyCodex = buildCodexThreadConfig({
    mcpServers: [],
    trimUserExtensions: true,
    userMcpServers: [],
    keepMcpServers: [],
    addDirs: [],
    profile: 'read-only',
    denyRead: extra,
  });
  const agy = (permission: 'auto_edit' | 'read_only') =>
    agyHomeProfile({
      member: true,
      unattended: true,
      permission,
      sandbox: true,
      cwd: '/work',
      userHome: '/home',
      tmpDir: '/tmp',
      protectedPaths: extra,
    });
  const denyRead = sandboxDenyRead(extra);
  const profiles = {
    codex,
    readOnlyCodex,
    agy: agy('auto_edit'),
    readOnlyAgy: agy('read_only'),
    claude: buildClaudeSandboxSettings({ cwd: '/work', tmpDir: '/tmp', denyRead }),
    readOnlyClaude: buildClaudeReadOnlySettings(denyRead),
  };
  for (const [name, profile] of Object.entries(profiles)) assert.ok(JSON.stringify(profile).includes(dir), name);
  const checkout = { root: '/work', gitDirs: [] };
  const environment = commandSandboxProfile({ writable: ['/work'], denyRead, network: true, home: '/home', checkout });
  assert.match(environment, /deny file-read[\s\S]*codex-accounts/, 'environment setup and kernel-run commands');
  assert.ok(isCredentialPath(`${dir}/00000000000000ff/auth.json`), 'file preview');
});
