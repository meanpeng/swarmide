import assert from 'node:assert/strict';
import test from 'node:test';
import type { ApprovalRequest } from '@swarmide/shared';
import { ClaudeCodeAdapter } from '../src/adapters/claude';
import { buildClaudeArgs } from '../src/adapters/claude-launch';
import { buildClaudeSandboxSettings, parseSandboxStatus } from '../src/adapters/claude-sandbox';
import { kernelProtectedPaths, SANDBOX_DENY_READ, sandboxDenyRead } from '../src/util/deny-read';
import { isApprovalRaw, type ApprovalRaw } from '../src/adapters/approval-raw';
import { emptyCharter } from '../src/db/store';
import { describeSessionApproval, evaluatePolicy, withSessionHints } from '../src/orchestrator/policy';
import { collect, ofType, openOpts, replayRig } from './helpers/adapters';
import { asArray } from '../src/util/json';
import { dig, expectRecord } from './helpers/json';
import { loadFixture } from './helpers/replay';

const BASE_ARGS = {
  modelId: 'sonnet',
  effort: null,
  systemAppend: null,
  mcpServers: [],
  trimUserExtensions: false,
  addDirs: [],
  nativeId: 'x',
  resume: false,
};
const SANDBOX = { cwd: '/wt/seat', tmpDir: '/private/var/folders/xx/T' };

function settingsOf(args: string[]): unknown {
  const i = args.indexOf('--settings');
  return i < 0 ? null : JSON.parse(args[i + 1]!);
}
/** A string-array field of the settings JSON (empty when absent, so `includes` assertions fail loudly). */
const listAt = (v: unknown, ...path: string[]): unknown[] => asArray(dig(v, ...path));

test('buildClaudeArgs: auto_edit + sandbox gets a --settings JSON that confines writes and denies credentials/commit/push', () => {
  const args = buildClaudeArgs({ ...BASE_ARGS, permission: 'auto_edit', sandbox: SANDBOX });
  assert.deepEqual(args.slice(args.indexOf('--permission-mode'), args.indexOf('--permission-mode') + 2), [
    '--permission-mode',
    'acceptEdits',
  ]);
  const s = settingsOf(args);
  assert.equal(dig(s, 'sandbox', 'enabled'), true);
  assert.equal(dig(s, 'sandbox', 'autoAllowBashIfSandboxed'), true);
  assert.equal(dig(s, 'sandbox', 'allowUnsandboxedCommands'), true, 'escapes come back to the host as approvals');
  assert.equal(dig(s, 'sandbox', 'failIfUnavailable'), true, 'never silently run unconfined');
  assert.deepEqual(dig(s, 'sandbox', 'network', 'allowedDomains'), []);
  assert.deepEqual(dig(s, 'sandbox', 'filesystem', 'allowWrite'), ['/wt/seat', '/private/var/folders/xx/T']);
  assert.deepEqual(dig(s, 'sandbox', 'filesystem', 'denyRead'), [...SANDBOX_DENY_READ]);
  for (const p of [
    '~/.ssh',
    '~/.aws',
    '~/.gnupg',
    '~/.kube',
    '~/.netrc',
    '~/.npmrc',
    '~/.config/gh',
    '~/.git-credentials',
    '~/Library/Keychains',
    '~/.codex/auth.json',
    '~/.claude/.credentials.json',
    '~/.claude.json',
  ])
    assert.ok(listAt(s, 'sandbox', 'filesystem', 'denyRead').includes(p), p);
  assert.deepEqual(listAt(s, 'permissions', 'deny').slice(0, 2), ['Bash(git commit:*)', 'Bash(git push:*)']);
  assert.ok(listAt(s, 'permissions', 'deny').includes('Read(~/.ssh/**)'), 'the Read tool is denied the same paths as Bash');
  assert.ok(listAt(s, 'permissions', 'deny').includes('Read(~/.claude.json)'), '~/.claude.json is denied for Read tool');
});

test('buildClaudeArgs: protected kernel paths reach both the sandbox and the Read deny rules; read-only gets Read rules only', () => {
  const denyRead = sandboxDenyRead(kernelProtectedPaths('/data'));
  assert.ok(denyRead.includes('/data/kernel.sqlite') && denyRead.includes('/data/codex-home') && !denyRead.includes('/data/worktrees'));
  const s = settingsOf(buildClaudeArgs({ ...BASE_ARGS, permission: 'auto_edit', sandbox: { ...SANDBOX, denyRead } }));
  assert.ok(listAt(s, 'sandbox', 'filesystem', 'denyRead').includes('/data/kernel.sqlite'));
  assert.ok(listAt(s, 'permissions', 'deny').includes('Read(//data/kernel.sqlite)'), 'absolute paths use the // prefix');
  const ro = expectRecord(settingsOf(buildClaudeArgs({ ...BASE_ARGS, permission: 'read_only', denyRead })), 'read-only settings');
  assert.equal(ro.sandbox, undefined);
  assert.ok(listAt(ro, 'permissions', 'deny').includes('Read(~/.ssh/**)'));
  assert.ok(listAt(ro, 'permissions', 'deny').includes('Read(~/.claude.json)'));
  assert.ok(listAt(ro, 'permissions', 'deny').includes('Read(//data/codex-home/**)'));
});

test('buildClaudeArgs: no sandbox settings without sandbox, and never for ask / read_only / full_access', () => {
  assert.equal(settingsOf(buildClaudeArgs({ ...BASE_ARGS, permission: 'auto_edit' })), null);
  assert.equal(settingsOf(buildClaudeArgs({ ...BASE_ARGS, permission: 'auto_edit', sandbox: null })), null);
  for (const permission of ['ask', 'full_access'] as const)
    assert.equal(settingsOf(buildClaudeArgs({ ...BASE_ARGS, permission, sandbox: SANDBOX })), null, permission);
  assert.equal(expectRecord(settingsOf(buildClaudeArgs({ ...BASE_ARGS, permission: 'read_only', sandbox: SANDBOX }))).sandbox, undefined);
});

test('buildClaudeSandboxSettings dedups cwd == tmpDir', () => {
  assert.deepEqual(dig(buildClaudeSandboxSettings({ cwd: '/a', tmpDir: '/a' }), 'sandbox', 'filesystem', 'allowWrite'), ['/a']);
});

test('parseSandboxStatus: real `claude sandbox status` output, unsupported hosts and garbage', () => {
  const ok =
    '{"statusVersion":3,"available":false,"installed":false,"reasons":["Windows sandbox install is only available on native Windows."],"supported":true,"enabled":false,"unavailableReason":null}';
  assert.equal(parseSandboxStatus(ok), true);
  assert.equal(parseSandboxStatus(ok.replace('"supported":true', '"supported":false')), false);
  assert.equal(parseSandboxStatus(ok.replace('"unavailableReason":null', '"unavailableReason":"bubblewrap not found"')), false);
  assert.equal(parseSandboxStatus('not json'), false);
  assert.equal(parseSandboxStatus(''), false);
});

test('probe(): capabilities.sandbox follows `claude sandbox status`; the adapter refuses to sandbox when it is unavailable', async () => {
  const status = '{"supported":true,"unavailableReason":null}';
  const yes = replayRig(loadFixture('claude', 'claude-sandbox-escape'), 'claude', { execStdout: status });
  const a = new ClaudeCodeAdapter(yes.deps);
  assert.equal((await a.probe()).sandbox, 'cli');
  assert.ok(yes.execs.some((e) => e.args.join(' ') === 'sandbox status'));
  await a.open(openOpts({ permission: 'auto_edit', sandbox: true, cwd: '/wt/seat' }));
  assert.ok(dig(settingsOf(yes.spawns[0]!.args), 'sandbox', 'enabled'), 'sandboxed session gets --settings');

  const no = replayRig(loadFixture('claude', 'claude-sandbox-escape'), 'claude', {
    execStdout: '{"supported":false,"unavailableReason":"x"}',
  });
  const b = new ClaudeCodeAdapter(no.deps);
  assert.equal((await b.probe()).sandbox, 'none');
  await b.open(openOpts({ permission: 'auto_edit', sandbox: true, cwd: '/wt/seat' }));
  assert.equal(settingsOf(no.spawns[0]!.args), null, 'fall back to host policy, never half-configure a sandbox');
});

test('replay (real control frames): SandboxNetworkAccess and dangerouslyDisableSandbox are classified for the policy engine', async () => {
  const r = replayRig(loadFixture('claude', 'claude-sandbox-escape'), 'claude');
  const a = new ClaudeCodeAdapter(r.deps);
  const evs = collect(a);
  const h = await a.open(openOpts({ permission: 'auto_edit' }));
  await a.send(h, { text: 'curl' });
  await r.transport.idle();
  assert.equal(ofType(evs, 'approval_request').length, 1);
  const net = ofType(evs, 'approval_request')[0]!;
  assert.ok(isApprovalRaw(net.rawInput));
  const netRaw = net.rawInput as ApprovalRaw;
  assert.equal(netRaw.tool, 'SandboxNetworkAccess');
  assert.equal(netRaw.kind, 'permission_escalation');
  assert.equal(netRaw.networkHost, 'example.com');
  assert.match(net.title, /沙箱请求联网：example\.com/);
  await a.respondApproval(h, net.nativeRequestId, { decision: 'deny', message: 'no' });
  const netDecision = evaluatePolicy({
    permission: 'auto_edit',
    charter: emptyCharter(),
    writableRoot: '/wt/seat',
    cwd: '/wt/seat',
    raw: netRaw,
    command: null,
    paths: [],
  });
  assert.equal(netDecision.action, 'ask');
  assert.equal(netDecision.hardGate, false, 'network requests are requestable, not hard-gated');
  assert.equal(netDecision.category, 'network');
  assert.match(netDecision.reason, /沙箱请求联网/);

  await r.transport.idle();
  assert.equal(ofType(evs, 'approval_request').length, 2);
  const esc = ofType(evs, 'approval_request')[1]!;
  const escRaw = esc.rawInput as ApprovalRaw;
  assert.equal(escRaw.sandboxEscape, true);
  assert.equal(escRaw.confined, undefined, 'an escape is never confined');
  assert.equal(escRaw.kind, 'command');
  assert.match(esc.title, /沙箱外执行/);
  await a.respondApproval(h, esc.nativeRequestId, { decision: 'deny', message: 'no' });
  await r.transport.idle();
});

const bash = (command: string, extra: Partial<ApprovalRaw> = {}): ApprovalRaw => ({
  tool: 'Bash',
  kind: 'command',
  swarmTool: false,
  input: { command, dangerouslyDisableSandbox: true },
  sandboxEscape: true,
  ...extra,
});
function decide(raw: ApprovalRaw, permission: 'auto_edit' | 'ask' | 'full_access' | 'read_only', allow: string[] = []) {
  const command = typeof (raw.input as { command?: unknown })?.command === 'string' ? (raw.input as { command: string }).command : null;
  return evaluatePolicy({
    permission,
    charter: { ...emptyCharter(), autoApproveCommands: allow },
    writableRoot: '/wt/seat',
    cwd: '/wt/seat',
    raw,
    command,
    paths: [],
  });
}

test('policy: a sandbox escape is ALWAYS asked — allowlist, read-only commands and task grants do not apply', () => {
  for (const cmd of ['ls', 'git status', 'npm test', 'python3 -c "print(1)"']) {
    const d = decide(bash(cmd), 'auto_edit', ['ls *', 'git status *', 'npm test *']);
    assert.equal(d.action, 'ask', cmd);
    assert.equal(d.hardGate, false);
    assert.match(d.reason, /沙箱外执行/);
  }
  assert.equal(decide(bash('ls'), 'read_only').action, 'deny', 'read-only seats still cannot execute');
  assert.equal(decide(bash('git push origin main'), 'auto_edit').hardGate, true, 'hard gates still win');
});

test('policy: the same command inside the sandbox world is untouched (no escape flag -> normal rules)', () => {
  const plain: ApprovalRaw = { tool: 'Bash', kind: 'command', swarmTool: false, input: { command: 'ls' } };
  assert.equal(decide(plain, 'auto_edit').action, 'approve');
});

test('session approval: escapes can never be remembered for the task, with a reason', () => {
  const info = describeSessionApproval('ls', false, true);
  assert.equal(info.sessionPattern, null);
  assert.match(info.sessionDisabledReason ?? '', /沙箱外执行/);
  assert.equal(describeSessionApproval('ls', false, false).sessionDisabledReason, null);
});

const confined = (command: string): ApprovalRaw => ({
  tool: 'Bash',
  kind: 'command',
  swarmTool: false,
  input: { command },
  confined: true,
});

test('policy: a confined command (Claude asks for `cd dir && <write>` even inside the sandbox) is approved for auto_edit', () => {
  for (const cmd of ['cd sub && rm -f a.txt', "cd demos/x && cat > eras.js <<'EOF'\nx\nEOF", 'mkdir -p a && cp b a/']) {
    const d = decide(confined(cmd), 'auto_edit');
    assert.equal(d.action, 'approve', cmd);
    assert.match(d.reason, /沙箱内执行/);
  }
  // The sandbox does not lift hard gates, network, commits or the read-only profile.
  assert.equal(decide(confined('cd sub && rm -rf build'), 'auto_edit').hardGate, true);
  assert.equal(decide(confined('cd sub && git push'), 'auto_edit').action, 'ask');
  assert.equal(decide(confined('cd sub && git commit -m x'), 'auto_edit').action, 'deny');
  assert.equal(decide(confined('cd sub && rm -f a.txt'), 'read_only').action, 'deny');
  assert.equal(decide(confined('cd sub && rm -f a.txt'), 'ask').action, 'ask');
  // Without the adapter's confinement mark the kernel keeps its own segment check.
  assert.equal(decide({ ...confined('cd sub && rm -f a.txt'), confined: undefined }, 'auto_edit').action, 'ask');
});

test('withSessionHints derives sandboxEscape / networkEgress from the persisted raw input', () => {
  const base = {
    id: 'a',
    taskId: 't',
    seatId: 's',
    sessionId: 'e',
    backend: 'claude-code',
    nativeRequestId: 'n',
    kind: 'command',
    title: 't',
    command: 'ls',
    paths: [],
    cwd: '/wt',
    hardGate: false,
    state: 'pending',
    decidedBy: null,
    createdAt: 1,
    decidedAt: null,
  } as unknown as ApprovalRequest;
  const esc = withSessionHints({ ...base, rawInput: { command: 'ls', dangerouslyDisableSandbox: true } });
  assert.equal(esc.sandboxEscape, true);
  assert.equal(esc.sessionPattern, null);
  assert.match(esc.sessionDisabledReason ?? '', /沙箱外执行/);
  const net = withSessionHints({
    ...base,
    kind: 'permission_escalation',
    command: null,
    hardGate: true,
    rawInput: { host: 'example.com', sandboxNetwork: true },
  });
  assert.equal(net.networkEgress, true);
  const plain = withSessionHints({ ...base, rawInput: { command: 'ls' } });
  assert.equal(plain.sandboxEscape, undefined);
  assert.equal(plain.networkEgress, undefined);
});
