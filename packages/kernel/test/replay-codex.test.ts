import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SessionOpenOptions } from '@swarmide/shared';
import { CodexAdapter, buildCodexThreadConfig } from '../src/adapters/codex';
import { isApprovalRaw } from '../src/adapters/approval-raw';
import type { AdapterControl } from '../src/adapters/types';
import type { ProcRow } from '../src/util/proc';
import { collect, fakeInspector, ofType, openOpts, replayRig } from './helpers/adapters';
import { loadFixture } from './helpers/replay';

const CWD = '/tmp/swarmide-spike-XXXX';
const USER_MCP = ['openaiDeveloperDocs', 'frontend-game-v6', 'node_repl', 'frontend-game-v5'];

async function rig(name: string, open: Partial<SessionOpenOptions>, extra: { skippable?: string[]; rows?: ProcRow[]; cwds?: Record<number, string>; skipOpen?: boolean } = {}) {
  const inspector = fakeInspector(extra.rows ?? [], extra.cwds ?? {});
  const r = replayRig(loadFixture('codex', name), 'jsonrpc', {
    inspector,
    skippable: extra.skippable ?? [],
    synthetic: (m) => (m.method === 'config/read' ? { config: { mcp_servers: USER_MCP } } : {}),
  });
  const a = new CodexAdapter(r.deps);
  const evs = collect(a);
  const control: AdapterControl[] = [];
  a.onControl((c) => control.push(c));
  const h = extra.skipOpen ? null : await a.open(openOpts({ modelId: 'gpt-6.2-astra', effort: 'low', ...open }));
  return { ...r, a, evs, h: h!, control, inspector };
}

const lastMessage = (evs: ReturnType<typeof collect>) => ofType(evs, 'message').at(-1)?.text ?? '';
const sent = (w: any[], method: string) => w.filter((x) => x.method === method);

test('codex-basics: initialize, model/list, rateLimits, thread/start, streamed turn, token usage', async () => {
  const { a, evs, transport, spawns } = await rig('codex-basics', {}, { skipOpen: true, skippable: ['req:config/read'] });
  const models = await a.listModels();
  assert.equal(models.error, null);
  const sol = models.models.find((m) => m.modelId === 'gpt-6.2-sol')!;
  assert.equal(sol.isDefault, true);
  assert.deepEqual(sol.efforts, ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  const [quota] = await a.readQuota();
  assert.deepEqual(quota!.windows.map((w) => [w.name, w.windowMinutes, w.usedFraction, w.status]), [['primary', 300, 0.34, 'allowed'], ['secondary', 10080, 0.05, 'allowed']]);
  assert.equal(quota!.plan, 'plus');
  assert.equal(quota!.windows[0]!.resetsAt, 1796301500 * 1000);
  const init = sent(transport.written, 'initialize')[0];
  assert.deepEqual(init.params.capabilities, { experimentalApi: true, requestAttestation: false });
  assert.equal(sent(transport.written, 'initialized').length, 1);

  const h = await a.open(openOpts({ modelId: 'gpt-6.2-astra', effort: 'low', permission: 'read_only' }));
  assert.equal(spawns.length, 1, 'read-only sessions reuse the shared app-server');
  assert.deepEqual(spawns[0]!.args, ['app-server', '--listen', 'stdio://']);
  const ts = sent(transport.written, 'thread/start')[0].params;
  assert.equal(ts.sandbox, 'read-only');
  assert.equal(ts.approvalPolicy, 'never');
  assert.equal(h.nativeId, '00000000-0000-4000-8000-000000000002');
  await a.send(h, { text: 'Reply with exactly: pong' });
  assert.equal(sent(transport.written, 'turn/start')[0].params.effort, 'low');
  await transport.idle();
  assert.deepEqual(ofType(evs, 'text_delta').map((e) => e.text).join(''), 'pong');
  assert.equal(lastMessage(evs), 'pong');
  const u = ofType(evs, 'usage').at(-1)!;
  assert.equal(u.context.usedTokens, 24466);
  assert.equal(u.sessionTotals?.inputTokens, 24461);
  assert.equal(u.sessionTotals?.cachedInputTokens, 7296);
  assert.equal(u.context.windowTokens, 258400);
  assert.equal(u.context.usedProvenance, 'reported');
  const end = ofType(evs, 'turn_end')[0]!;
  assert.equal(end.stopReason, 'end_turn');
  assert.equal(end.totals?.outputTokens, 5);
  assert.equal(ofType(evs, 'turn_started').length, 1, 'turn/started notification does not duplicate the turn');
  assert.equal(ofType(evs, 'raw').length, 0, 'every recorded notification is mapped or knowingly ignored');
});

test('codex-shared-close: resume waits for unsubscribe and retries when the thread is still unloading', async () => {
  const threadId = 'native-read-only';
  const r = replayRig([
    { dir: 'out', msg: { id: 1, method: 'thread/unsubscribe' } },
    { dir: 'out', msg: { id: 2, method: 'model/list' } },
    { dir: 'in', msg: { id: 1, result: { status: 'unsubscribed' } } },
    { dir: 'in', msg: { id: 2, result: { data: [] } } },
    { dir: 'out', msg: { id: 3, method: 'thread/resume' } },
    { dir: 'in', msg: { id: 3, error: { code: -32600, message: `thread ${threadId} is closing` } } },
    { dir: 'out', msg: { id: 4, method: 'model/list' } },
    { dir: 'in', msg: { method: 'thread/closed', params: { threadId } } },
    { dir: 'in', msg: { id: 4, result: { data: [] } } },
  ], 'jsonrpc', {
    synthetic: ({ method }) => (method === 'thread/start' || method === 'thread/resume') ? { thread: { id: threadId } } : {},
  });
  const a = new CodexAdapter(r.deps);
  const evs = collect(a);
  const first = await a.open(openOpts({ permission: 'read_only' }));
  const closing = a.close(first);
  await r.transport.idle();
  const reopening = a.open(openOpts({
    sessionId: 'es_resumed' as SessionOpenOptions['sessionId'],
    permission: 'read_only',
    resumeNativeId: threadId,
  }));
  await r.transport.idle();
  assert.deepEqual(sent(r.transport.written, 'thread/unsubscribe').map(({ params }) => params), [{ threadId }]);
  assert.equal(sent(r.transport.written, 'thread/resume').length, 0);
  assert.equal(ofType(evs, 'session_closed').length, 0);

  // Catalog requests release the delayed unsubscribe response and then the unload notification.
  await a.listModels();
  await closing;
  await r.transport.idle();
  assert.equal(sent(r.transport.written, 'thread/resume').length, 1);
  assert.equal(ofType(evs, 'session_closed').length, 1);
  await a.listModels();
  assert.equal((await reopening).nativeId, threadId);
  assert.equal(sent(r.transport.written, 'thread/resume').length, 2);
  assert.equal(r.spawns.length, 1);
  assert.equal(r.transport.exited, false);
  await a.shutdown();
});

for (const [caseName, result] of [
  ['delayed native unload', { status: 'unsubscribed' }],
  ['unsupported unsubscribe', undefined],
] as const) {
  test(`codex-shared-close: ${caseName} allows close and resume without a notification`, async () => {
    const r = replayRig([], 'jsonrpc', {
      synthetic: ({ method }) => method === 'thread/unsubscribe' ? result : { thread: { id: 'native' } },
    });
    const a = new CodexAdapter(r.deps);
    const first = await a.open(openOpts({ permission: 'read_only' }));
    await a.close(first);
    const second = await a.open(openOpts({ permission: 'read_only', resumeNativeId: first.nativeId }));
    assert.equal(second.nativeId, first.nativeId);
    assert.equal(r.spawns.length, 1);
    await a.shutdown();
  });
}

test('codex-approvals: requestApproval -> accept / decline (declined command never runs)', async () => {
  const { a, h, evs, transport } = await rig('codex-approvals', { permission: 'ask' });
  const ts = sent(transport.written, 'thread/start')[0].params;
  assert.deepEqual([ts.sandbox, ts.approvalPolicy], ['workspace-write', 'untrusted']);
  await a.send(h, { text: 'two commands' });
  await transport.idle();
  const first = ofType(evs, 'approval_request')[0]!;
  assert.equal(first.nativeRequestId, '0');
  assert.equal(first.command, "/bin/zsh -lc 'touch allowed.txt'");
  assert.ok(isApprovalRaw(first.rawInput) && first.rawInput.kind === 'command');
  await a.respondApproval(h, '0', { decision: 'allow', scope: 'once' });
  assert.deepEqual(transport.written.at(-1), { jsonrpc: '2.0', id: 0, result: { decision: 'accept' } });
  await transport.idle();
  const second = ofType(evs, 'approval_request')[1]!;
  await a.respondApproval(h, second.nativeRequestId, { decision: 'deny', message: 'no' });
  assert.deepEqual(transport.written.at(-1), { jsonrpc: '2.0', id: 1, result: { decision: 'decline' } });
  await transport.idle();
  assert.equal(ofType(evs, 'tool_update').find((t) => t.toolCallId === second.toolCallId && t.status === 'denied')?.status, 'denied');
  assert.equal(ofType(evs, 'turn_end')[0]!.stopReason, 'end_turn');
  assert.match(lastMessage(evs), /declined/);
});

test('codex-compact: thread/compact/start completes via contextCompaction item; post-compaction readings estimated', async () => {
  const { a, h, evs, transport } = await rig('codex-compact', { permission: 'read_only' });
  await a.send(h, { text: 'ORCHID paragraph' });
  await transport.idle();
  assert.equal(ofType(evs, 'usage').at(-1)!.context.usedTokens, 23874);
  await a.compact(h);
  await transport.idle();
  const c = ofType(evs, 'compacted')[0]!;
  assert.deepEqual([c.preTokens, c.postTokens, c.native], [23874, null, true]);
  const during = ofType(evs, 'usage').find((u) => u.context.usedTokens === 27504)!;
  assert.equal(during.context.usedProvenance, 'estimated', 'S0 D4: anomalous reading during compaction');
  assert.equal(ofType(evs, 'turn_end')[1]!.totals, null);
  await a.send(h, { text: 'What is the project codename?' });
  await transport.idle();
  assert.equal(lastMessage(evs), 'ORCHID');
  const next = ofType(evs, 'usage').filter((u) => u.context.usedTokens === 24686)[0]!;
  assert.equal(next.context.usedProvenance, 'estimated', 'first reading after compaction stays estimated');
  assert.equal(sent(transport.written, 'thread/compact/start').length, 1);
});

const appServer = (pid = 4242): ProcRow => ({ pid, ppid: 1, pgid: pid, command: 'codex app-server --listen stdio://' });

test('codex-interrupt: interrupted turn; leftover shell matched by command+cwd and killed (D1)', async () => {
  const rows = [appServer(), { pid: 30048, ppid: 4242, pgid: 4242, command: '/bin/zsh -lc sleep 53 && echo finished > marker.txt' }, { pid: 30049, ppid: 30048, pgid: 4242, command: 'sleep 53' }];
  const { a, h, evs, transport, inspector, control } = await rig('codex-interrupt', { permission: 'full_access' }, { rows, cwds: { 30048: CWD, 30049: CWD } });
  await a.send(h, { text: 'sleep 53' });
  await transport.idle();
  await a.interrupt(h);
  assert.deepEqual(sent(transport.written, 'turn/interrupt')[0].params, { threadId: h.nativeId, turnId: '00000000-0000-4000-8000-000000000003' });
  await transport.idle();
  assert.equal(ofType(evs, 'turn_end')[0]!.stopReason, 'interrupted');
  assert.deepEqual(inspector.killed.map((k) => k.pid), [30049, 30048], 'subtree killed children-first, never the app-server');
  assert.equal(control.length, 0);
  await a.send(h, { text: 'Reply with exactly: STILL-HERE' });
  await transport.idle();
  assert.equal(lastMessage(evs), 'STILL-HERE');
});

test('codex-interrupt-orphan: ambiguous match -> write lock frozen until codex reports the item finished', async () => {
  const cmd = `/bin/zsh -lc node -e setTimeout(()=>require('fs').writeFileSync('marker.txt','x'),20000)`;
  const rows = [appServer(), { pid: 501, ppid: 4242, pgid: 4242, command: cmd }, { pid: 502, ppid: 4242, pgid: 4242, command: cmd }];
  const { a, h, transport, inspector, control, evs } = await rig('codex-interrupt-orphan', { permission: 'full_access' }, { rows, cwds: { 501: CWD, 502: CWD } });
  await a.send(h, { text: 'node 20s' });
  await transport.idle();
  await a.interrupt(h);
  await transport.idle();
  assert.equal(inspector.killed.length, 0, 'never kill on an ambiguous match');
  assert.deepEqual(control.map((c) => c.type === 'write_lock' && c.frozen), [true, false]);
  assert.ok(ofType(evs, 'error').some((e) => /写锁已冻结/.test(e.message)));
  // the recorded late completion (S0: marker written at 20s) is what released the lock
  assert.equal(ofType(evs, 'tool_update').at(-1)!.status, 'completed');
});

test('codex-interrupt-orphan-interrupt_on_cancel: feature flag ineffective; unmatched process freezes the lock', async () => {
  const { a, h, transport, control } = await rig('codex-interrupt-orphan-interrupt_on_cancel', { permission: 'full_access' }, { rows: [appServer()] });
  assert.equal(sent(transport.written, 'thread/start')[0].params.config['features.interrupt_on_cancel'], undefined, 'we do not rely on interrupt_on_cancel');
  await a.send(h, { text: 'node 20s' });
  await transport.idle();
  await a.interrupt(h);
  await transport.idle();
  assert.equal(control[0]?.type === 'write_lock' && control[0].frozen, true);
  const late = transport.frames.some((f) => f.msg?.method === 'item/completed' && f.msg.params?.item?.type === 'commandExecution');
  if (late) assert.equal(control.at(-1)?.type === 'write_lock' && control.at(-1)!.type === 'write_lock' && (control.at(-1) as { frozen: boolean }).frozen, false);
});

test('codex-interrupt-orphan-kernel_kill: exec-replaced shell matched via inner command, killed -> exit 143', async () => {
  const rows = [appServer(), { pid: 7663, ppid: 4242, pgid: 4242, command: `node -e setTimeout(()=>require('fs').writeFileSync('marker.txt','x'),20000)` }];
  const { a, h, evs, transport, inspector, control } = await rig('codex-interrupt-orphan-kernel_kill', { permission: 'full_access' }, { rows, cwds: { 7663: '/tmp/swarmide-spike-XXXX/' } });
  await a.send(h, { text: 'node 20s' });
  await transport.idle();
  await a.interrupt(h);
  await transport.idle();
  assert.deepEqual(inspector.killed, [{ pid: 7663, signal: 'SIGTERM' }]);
  assert.equal(control.length, 0);
  const fin = ofType(evs, 'tool_update').at(-1)!;
  assert.equal(fin.status, 'failed');
  assert.match(fin.error ?? '', /143/);
});

test('codex-mcp: worker trimming (apps/plugins/user MCP off) + swarm MCP with approve mode; tool call mapped', async () => {
  const { a, h, evs, transport } = await rig(
    'codex-mcp',
    { permission: 'read_only', trimUserExtensions: true, mcpServers: [{ name: 'swarm', command: '/usr/local/bin/node', args: ['shim.js', '--seat', 's1'], env: {} }] },
    { skippable: ['req:mcpServerStatus/list'] },
  );
  const recorded = transport.frames.find((f) => f.dir === 'out' && f.msg?.method === 'thread/start')!.msg.params.config;
  const ours = sent(transport.written, 'thread/start')[0].params.config;
  for (const k of Object.keys(recorded).filter((k) => !k.startsWith('mcp_servers.swarm.'))) assert.deepEqual(ours[k], recorded[k], k);
  assert.equal(ours['mcp_servers.swarm.default_tools_approval_mode'], 'approve');
  assert.ok(!Object.keys(ours).some((k) => /openai_base_url|model_provider|model_catalog/.test(k)), 'gateway config untouched');
  assert.equal(transport.extra[0].method, 'config/read', 'user MCP list is read, not hard-coded');
  await a.send(h, { text: 'Call spike_secret' });
  await transport.idle();
  const call = ofType(evs, 'tool_call').find((t) => t.kind === 'mcp')!;
  assert.equal(call.name, 'swarm.spike_secret');
  assert.equal(ofType(evs, 'tool_update').find((t) => t.toolCallId === call.toolCallId)?.status, 'completed');
  assert.match(lastMessage(evs), /SPIKE-HT7IIEY1/);
});

test('codex config builder: lead/solo chat keeps user extensions', () => {
  const cfg = buildCodexThreadConfig({ mcpServers: [], trimUserExtensions: false, userMcpServers: USER_MCP, keepMcpServers: ['magpie'], addDirs: [] });
  assert.deepEqual(cfg, {});
  const w = buildCodexThreadConfig({ mcpServers: [], trimUserExtensions: true, userMcpServers: [...USER_MCP, 'magpie'], keepMcpServers: ['magpie'], addDirs: [] });
  assert.equal(w['mcp_servers.magpie.enabled'], undefined);
  assert.equal(w['features.apps'], false);
});

test('codex-resume: thread/resume{excludeTurns} in a fresh app-server keeps memory', async () => {
  const { a, h, evs, transport } = await rig('codex-resume', { permission: 'read_only', resumeNativeId: '00000000-0000-4000-8000-000000000001' });
  const p = sent(transport.written, 'thread/resume')[0].params;
  assert.equal(p.threadId, '00000000-0000-4000-8000-000000000001');
  assert.equal(p.excludeTurns, true);
  await a.send(h, { text: 'What codeword?' });
  await transport.idle();
  assert.equal(lastMessage(evs), 'MANGO-19');
});

test('codex-sandbox-readonly: read-only sandbox blocks the write at CLI level', async () => {
  const { a, h, evs, transport } = await rig('codex-sandbox-readonly', { permission: 'read_only' });
  await a.send(h, { text: 'echo x > ro.txt' });
  await transport.idle();
  assert.match(lastMessage(evs), /operation not permitted/);
  assert.equal(ofType(evs, 'approval_request').length, 0);
});

test('codex-sandbox-worktree: agent cannot git-commit inside a linked worktree (kernel commits instead)', async () => {
  const { a, h, evs, transport } = await rig('codex-sandbox-worktree', { permission: 'auto_edit' });
  await a.send(h, { text: 'echo hi; git add; git commit' });
  await transport.idle();
  assert.match(lastMessage(evs), /index\.lock'?: Operation not permitted/);
  assert.ok(ofType(evs, 'tool_call').every((t) => t.kind === 'execute'));
});

test('codex-steer: turn/steer with expectedTurnId merges into the running turn', async () => {
  const { a, h, evs, transport } = await rig('codex-steer', { permission: 'full_access' });
  await assert.rejects(a.steer(h, { text: 'too early' }), /no running turn/);
  const turnId = await a.send(h, { text: 'sleep 10' });
  await transport.idle();
  await a.steer(h, { text: 'Additional instruction: end your final reply with the word BANANA.' });
  assert.equal(sent(transport.written, 'turn/steer')[0].params.expectedTurnId, turnId);
  await transport.idle();
  assert.equal(ofType(evs, 'turn_end').length, 1);
  assert.match(lastMessage(evs), /BANANA/);
  assert.equal(ofType(evs, 'steer_accepted').length, 1);
});

test('codex-steer: a receipt after turn/completed still confirms delivery', async () => {
  const frames = loadFixture('codex', 'codex-steer');
  const request = frames.find((frame) => frame.dir === 'out' && frame.msg?.method === 'turn/steer')!;
  const receipt = frames.find((frame) => frame.dir === 'in' && frame.msg?.id === request.msg.id)!;
  const completion = frames.find((frame) => frame.msg?.method === 'turn/completed')!;
  frames.splice(frames.indexOf(receipt), 1);
  frames.splice(frames.indexOf(completion) + 1, 0, receipt);
  const { deps, transport } = replayRig(frames, 'jsonrpc');
  const adapter = new CodexAdapter(deps);
  const events = collect(adapter);
  try {
    const handle = await adapter.open(openOpts({ modelId: 'gpt-6.2-astra', effort: 'low', permission: 'full_access' }));
    const turnId = await adapter.send(handle, { text: 'sleep 10' });
    await transport.idle();
    await adapter.steer(handle, { text: 'follow-up' });
    assert.deepEqual(ofType(events, 'turn_end').map((ev) => ev.turnId), [turnId]);
    assert.equal(ofType(events, 'steer_accepted').length, 0);
  } finally { await adapter.shutdown(); }
});

test('codex-plan: turn/plan/updated normalizes stepFirst + inProgress into unified plan event', async () => {
  const frames = loadFixture('codex', 'codex-basics');
  const startIdx = frames.findIndex((f) => f.dir === 'out' && f.msg?.method === 'turn/start');
  const turnStart = frames[startIdx]!;
  const turnAck = frames.find((f) => f.dir === 'in' && f.msg?.id === turnStart.msg.id)!;
  const turnStarted = frames.find((f) => f.dir === 'in' && f.msg?.method === 'turn/started')!;
  const turnCompleted = frames.find((f) => f.dir === 'in' && f.msg?.method === 'turn/completed')!;
  const threadId = turnStart.msg.params.threadId;
  const turnId = turnStarted.msg.params.turn.id;
  const { deps, transport } = replayRig([
    ...frames.slice(0, startIdx),
    turnStart,
    turnAck,
    turnStarted,
    {
      dir: 'in',
      msg: {
        method: 'turn/plan/updated',
        params: {
          threadId,
          turnId,
          explanation: null,
          plan: [
            { step: '排查契约', status: 'completed' },
            { step: '实现状态机', status: 'inProgress' },
            { step: '补充单测', status: 'pending' },
          ],
        },
      },
    },
    turnCompleted,
  ], 'jsonrpc', {
    skippable: ['req:model/list', 'req:account/rateLimits/read', 'req:config/read'],
    synthetic: (m) => (m.method === 'config/read' ? { config: { mcp_servers: USER_MCP } } : {}),
  });
  const adapter = new CodexAdapter(deps);
  const events = collect(adapter);
  try {
    const handle = await adapter.open(openOpts({ modelId: 'gpt-6.2-astra', effort: 'low' }));
    await adapter.send(handle, { text: 'Reply with exactly: pong' });
    await transport.idle();
    const plans = ofType(events, 'plan');
    assert.equal(plans.length, 1);
    assert.deepEqual(plans[0]!.entries, [
      { content: '排查契约', status: 'completed' },
      { content: '实现状态机', status: 'in_progress' },
      { content: '补充单测', status: 'pending' },
    ]);
  } finally {
    await adapter.shutdown();
  }
});
