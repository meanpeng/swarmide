import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SessionOpenOptions } from '@swarmide/shared';
import { AgyAdapter } from '../src/adapters/agy';
import { composeAgyModelId, parseAgyUsage } from '../src/adapters/agy-protocol';
import { isApprovalRaw } from '../src/adapters/approval-raw';
import { collect, ofType, openOpts, replayRig, waitFor } from './helpers/adapters';
import { asRecord, type JsonRecord } from '../src/util/json';
import { dig } from './helpers/json';
import { loadFixture, type Frame, type ReplayOptions } from './helpers/replay';

async function rig(
  name: string,
  open: Partial<SessionOpenOptions> = {},
  extra: { skippable?: string[]; synthetic?: ReplayOptions['synthetic']; execStdout?: string } = {},
) {
  const r = replayRig(loadFixture('agy', name), 'jsonrpc', {
    skippable: extra.skippable ?? [],
    synthetic: extra.synthetic ?? (() => ({})),
    ...(extra.execStdout ? { execStdout: extra.execStdout } : {}),
  });
  const a = new AgyAdapter(r.deps);
  const evs = collect(a);
  const h = await a.open(openOpts({ modelId: 'gemini-4-hydrogen', effort: 'medium', ...open }));
  return { ...r, a, evs, h };
}
const lastMessage = (evs: ReturnType<typeof collect>) => ofType(evs, 'message').at(-1)?.text ?? '';
const sent = (w: readonly JsonRecord[], method: string) => w.filter((x) => x.method === method);
const promptSetup = () => {
  const basics = loadFixture('agy', 'agy-basics');
  return basics.slice(
    0,
    basics.findIndex((frame) => frame.msg?.method === 'session/prompt'),
  );
};
const promptRequest = (id: number): Frame => ({ dir: 'out', msg: { id, method: 'session/prompt' } });

test('agy-basics: acp initialize, session/new, set_model <model>-<tier> confirmed, streamed prompt with usage', async () => {
  const { a, h, evs, transport, spawns } = await rig('agy-basics');
  assert.deepEqual(spawns[0]!.args, ['acp', '--stdio', '--process-per-session']);
  assert.equal(dig(sent(transport.written, 'initialize')[0], 'params', 'protocolVersion'), 1);
  assert.equal(dig(sent(transport.written, 'session/set_model')[0], 'params', 'modelId'), 'gemini-4-hydrogen-medium');
  assert.equal(dig(sent(transport.written, 'session/set_mode')[0], 'params', 'modeId'), 'default');
  assert.equal(h.nativeId, '00000000-0000-4000-8000-000000000001');
  assert.equal(a.capabilities.readOnlyEnforcement, 'host_only');
  assert.equal(a.capabilities.steer, 'native');
  await a.send(h, { text: 'Reply with exactly: pong' });
  await transport.idle();
  assert.equal(lastMessage(evs), 'pong');
  const u = ofType(evs, 'usage').at(-1)!;
  assert.deepEqual([u.context.usedTokens, u.context.windowTokens, u.context.usedProvenance], [16347, 1048576, 'reported']);
  const end = ofType(evs, 'turn_end')[0]!;
  assert.equal(end.stopReason, 'end_turn');
  assert.deepEqual([end.totals?.outputTokens, end.totals?.reasoningTokens], [18, 16]);
  assert.equal(ofType(evs, 'error').length, 0, 'server-confirmed model matches the request');
  const models = await a.listModels();
  assert.ok(models.models.find((m) => m.modelId === 'gemini-4-hydrogen')?.efforts.includes('medium'));
  await assert.rejects(a.steer(h, { text: 'x' }), /no running turn to steer/);
});

test('agy-steer: overlapping prompts share a turn, keep tools open and sum usage', async () => {
  const setup = promptSetup();
  const sessionId = dig(setup.find((frame) => dig(frame.msg, 'result', 'sessionId'))?.msg, 'result', 'sessionId');
  const reply = (id: number, inputTokens: number): Frame => ({
    dir: 'in',
    msg: { id, result: { stopReason: 'end_turn', usage: { inputTokens } } },
  });
  const update = (sessionUpdate: string, body: object): Frame => ({
    dir: 'in',
    msg: { method: 'session/update', params: { sessionId, update: { sessionUpdate, ...body } } },
  });
  const { deps, transport } = replayRig(
    [
      ...setup,
      promptRequest(51),
      update('tool_call', { toolCallId: 'shell', kind: 'execute', status: 'in_progress' }),
      promptRequest(52),
      reply(51, 100),
      promptRequest(53),
      { dir: 'in', msg: { id: 53, error: { code: -32603, message: 'steer refused before handoff' } } },
      promptRequest(54),
      update('tool_call_update', { toolCallId: 'shell', status: 'completed', rawOutput: 'done' }),
      update('agent_message_chunk', { content: { type: 'text', text: 'steered reply' } }),
      reply(54, 400),
      reply(52, 200),
    ],
    'jsonrpc',
  );
  const adapter = new AgyAdapter(deps);
  const events = collect(adapter);
  try {
    const handle = await adapter.open(openOpts({ modelId: 'gemini-4-hydrogen', effort: 'medium' }));
    const turnId = await adapter.send(handle, { text: 'start' });
    await transport.idle();
    await adapter.steer(handle, { text: 'first follow-up' });
    assert.equal(adapter.isTurnActive(handle), true);
    assert.equal(ofType(events, 'turn_end').length, 0);
    await assert.rejects(adapter.steer(handle, { text: 'rejected follow-up' }), /steer refused/);
    assert.equal(ofType(events, 'turn_end').length, 0);
    await adapter.steer(handle, { text: 'second follow-up' });
    await transport.idle();
    assert.deepEqual(
      ofType(events, 'turn_started').map((ev) => ev.turnId),
      [turnId],
    );
    assert.deepEqual(
      ofType(events, 'steer_accepted').map((ev) => [ev.turnId, ev.text]),
      [
        [turnId, 'first follow-up'],
        [turnId, 'second follow-up'],
      ],
    );
    assert.deepEqual(
      ofType(events, 'tool_update').map((ev) => [ev.turnId, ev.toolCallId, ev.status]),
      [
        [turnId, 'shell', 'in_progress'],
        [turnId, 'shell', 'completed'],
      ],
      'a command result without exit_code is released at the end of the steered turn',
    );
    assert.deepEqual(
      ofType(events, 'turn_end').map((ev) => [ev.turnId, ev.stopReason, ev.totals?.inputTokens]),
      [[turnId, 'end_turn', 700]],
    );
    assert.equal(lastMessage(events), 'steered reply');
    assert.equal(sent(transport.written, 'session/cancel').length, 0);
    assert.equal(adapter.isTurnActive(handle), false);
  } finally {
    await adapter.shutdown();
  }
});

test('agy-tools: a command ends failed on a nonzero exit_code, once, and only inside the turn that started it', async () => {
  const setup = promptSetup();
  const sessionId = dig(setup.find((frame) => dig(frame.msg, 'result', 'sessionId'))?.msg, 'result', 'sessionId');
  const update = (sessionUpdate: string, body: object): Frame => ({
    dir: 'in',
    msg: { method: 'session/update', params: { sessionId, update: { sessionUpdate, ...body } } },
  });
  const call = (id: string, name = 'run_command', kind = 'execute') =>
    update('tool_call', { toolCallId: id, name, kind, status: 'in_progress' });
  const done = (id: string, rawOutput: unknown, status = 'completed') => update('tool_call_update', { toolCallId: id, status, rawOutput });
  const end = (id: number): Frame => ({ dir: 'in', msg: { id, result: { stopReason: 'end_turn' } } });
  const { deps, transport } = replayRig(
    [
      ...setup,
      promptRequest(51),
      call('fail'),
      call('ok'),
      call('plain'),
      call('read', 'read_file', 'read'),
      call('str'),
      call('async'),
      call('later'),
      call('dup'),
      call('stale'),
      done('fail', { output: 'Command exited with code 1.', exit_code: 1 }),
      done('ok', { output: 'Command exited with code 0.', exit_code: 0 }),
      done('plain', 'no structured result'),
      done('read', { content: 'x', exit_code: 3 }),
      done('str', '{"output":"boom","exit_code":127}'),
      done('async', { output: 'still running', exit_code: 2 }, 'in_progress'),
      done('async', { output: 'Command exited with code 2.', exit_code: 2 }),
      done('later', { output: 'Background command started.' }),
      done('later', { output: 'Command exited with code 1.', exit_code: 1 }),
      done('dup', { exit_code: 1 }),
      done('dup', { exit_code: 0 }),
      done('dup', 'x', 'failed'),
      update('tool_call_update', { toolCallId: 'unseen', kind: 'execute', status: 'completed', rawOutput: { exit_code: 1 } }),
      update('tool_call_update', { toolCallId: 'update-only', status: 'completed', rawOutput: 'plain result' }),
      done('denied', 'permission check failed', 'failed'),
      end(51),
      promptRequest(52),
      done('stale', { output: 'Command exited with code 1.', exit_code: 1 }),
      done('plain', { exit_code: 1 }),
      end(52),
    ],
    'jsonrpc',
  );
  const adapter = new AgyAdapter(deps);
  const events = collect(adapter);
  try {
    const handle = await adapter.open(openOpts({ modelId: 'gemini-4-hydrogen', effort: 'medium' }));
    const first = await adapter.send(handle, { text: 'run' });
    await transport.idle();
    const second = await adapter.send(handle, { text: 'again' });
    await transport.idle();
    assert.deepEqual(
      ofType(events, 'tool_update').map((ev) => [
        ev.turnId === first ? 1 : ev.turnId === second ? 2 : 0,
        ev.toolCallId,
        ev.status,
        ev.error ?? null,
      ]),
      [
        [1, 'fail', 'failed', 'exit 1'],
        [1, 'ok', 'completed', null],
        [1, 'plain', 'in_progress', null],
        [1, 'read', 'completed', null],
        [1, 'str', 'failed', 'exit 127'],
        [1, 'async', 'in_progress', null],
        [1, 'async', 'failed', 'exit 2'],
        [1, 'later', 'in_progress', null],
        [1, 'later', 'failed', 'exit 1'],
        [1, 'dup', 'failed', 'exit 1'],
        [1, 'update-only', 'completed', null],
        [1, 'denied', 'failed', 'permission check failed'],
        [1, 'plain', 'completed', null],
      ],
      'held completions are released at the end of their own turn; nothing from turn 1 lands in turn 2',
    );
    const failed = ofType(events, 'tool_update').find((ev) => ev.toolCallId === 'fail')!;
    assert.equal(
      failed.output,
      JSON.stringify({ output: 'Command exited with code 1.', exit_code: 1 }),
      'the command output stays visible',
    );
    const released = ofType(events, 'tool_update')
      .filter((ev) => ev.toolCallId === 'plain')
      .at(-1)!;
    assert.equal(released.output, 'no structured result');
    assert.ok(
      events.indexOf(released as never) < events.indexOf(ofType(events, 'turn_end').find((ev) => ev.turnId === first) as never),
      'released before its turn ends',
    );
  } finally {
    await adapter.shutdown();
  }
});

test('agy-tools: a late command result past the tombstone cap still never lands in a later turn', async () => {
  const setup = promptSetup();
  const sessionId = dig(setup.find((frame) => dig(frame.msg, 'result', 'sessionId'))?.msg, 'result', 'sessionId');
  const update = (sessionUpdate: string, body: object): Frame => ({
    dir: 'in',
    msg: { method: 'session/update', params: { sessionId, update: { sessionUpdate, ...body } } },
  });
  const calls = Array.from({ length: 300 }, (_, i) =>
    update('tool_call', { toolCallId: `c${i}`, name: 'run_command', kind: 'execute', status: 'in_progress' }),
  );
  const { deps, transport } = replayRig(
    [
      ...setup,
      promptRequest(51),
      ...calls,
      { dir: 'in', msg: { id: 51, result: { stopReason: 'end_turn' } } },
      promptRequest(52),
      update('tool_call_update', {
        toolCallId: 'c0',
        status: 'completed',
        rawOutput: { output: 'Command exited with code 1.', exit_code: 1 },
      }),
      update('tool_call_update', {
        toolCallId: 'c299',
        status: 'completed',
        rawOutput: { output: 'Command exited with code 1.', exit_code: 1 },
      }),
      { dir: 'in', msg: { id: 52, result: { stopReason: 'end_turn' } } },
    ],
    'jsonrpc',
  );
  const adapter = new AgyAdapter(deps);
  const events = collect(adapter);
  try {
    const handle = await adapter.open(openOpts({ modelId: 'gemini-4-hydrogen', effort: 'medium' }));
    await adapter.send(handle, { text: 'many' });
    await transport.idle();
    await adapter.send(handle, { text: 'next' });
    await transport.idle();
    assert.deepEqual(ofType(events, 'tool_update'), [], 'neither the evicted (c0) nor the tombstoned (c299) result reaches turn 2');
    assert.equal(ofType(events, 'turn_end').length, 2);
  } finally {
    await adapter.shutdown();
  }
});

test('agy-steer: explicit Stop racing with the handoff ends the logical turn once', async () => {
  const cancel: Frame = { dir: 'out', msg: { method: 'session/cancel' } };
  const cancelled = (id: number): Frame => ({ dir: 'in', msg: { id, result: { stopReason: 'cancelled' } } });
  const { deps, transport } = replayRig(
    [...promptSetup(), promptRequest(51), promptRequest(52), cancel, cancelled(51), cancel, cancelled(52)],
    'jsonrpc',
  );
  const adapter = new AgyAdapter(deps);
  const events = collect(adapter);
  try {
    const handle = await adapter.open(openOpts({ modelId: 'gemini-4-hydrogen', effort: 'medium' }));
    const turnId = await adapter.send(handle, { text: 'start' });
    const steer = adapter.steer(handle, { text: 'follow-up' });
    await adapter.interrupt(handle);
    await steer;
    await transport.idle();
    assert.deepEqual(
      ofType(events, 'turn_end').map((ev) => [ev.turnId, ev.stopReason]),
      [[turnId, 'interrupted']],
    );
    assert.equal(ofType(events, 'steer_accepted').length, 0);
    assert.equal(adapter.isTurnActive(handle), false);
  } finally {
    await adapter.shutdown();
  }
});

test('agy-catalog: concurrent cold lookups share the CLI probe and a real session supersedes it', async () => {
  const stdout =
    'Fetching available models...\n' +
    'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\n' +
    'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\n';
  const r = replayRig(loadFixture('agy', 'agy-basics'), 'jsonrpc', { execStdout: stdout });
  const a = new AgyAdapter(r.deps);
  const previews = await Promise.all([a.listModels(), a.listModels()]);
  assert.deepEqual(
    r.execs.map(({ args }) => args),
    [['models']],
  );
  assert.equal(r.spawns.length, 0);
  assert.equal(previews[0], previews[1]);
  assert.deepEqual(previews[0].models, [{ modelId: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', efforts: ['high'], isDefault: false }]);

  await a.open(openOpts({ modelId: 'gemini-4-hydrogen', effort: 'medium' }));
  const catalog = await a.listModels();
  assert.ok(catalog.models.find((m) => m.modelId === 'gemini-4-hydrogen')?.efforts.includes('medium'));
  assert.equal(r.execs.length, 1);
  await a.shutdown();
});

test('agy-close: the last open session does not retire a front with another session still opening', async () => {
  let nativeId = 0;
  const r = replayRig([], 'jsonrpc', {
    synthetic: ({ method }) => (method === 'session/new' ? { sessionId: `native-${++nativeId}` } : {}),
  });
  const a = new AgyAdapter(r.deps);
  const first = await a.open(openOpts());
  const write = r.transport.write.bind(r.transport);
  let acceptOpen: (() => void) | undefined;
  r.transport.write = (message) => {
    if ((message as { method?: string }).method === 'session/new') {
      acceptOpen = () => write(message);
    } else {
      write(message);
    }
  };
  const opening = a.open(openOpts({ sessionId: 'es_second' as SessionOpenOptions['sessionId'] }));
  await waitFor(() => Boolean(acceptOpen), 'second native open');
  await a.close(first);
  assert.equal(r.transport.exited, false);

  acceptOpen!();
  const second = await opening;
  assert.equal(second.nativeId, 'native-2');
  assert.equal(r.spawns.length, 1);
  await a.close(second);
  assert.equal(r.transport.exited, true);
});

test('agy: only unattended full-access sessions use the bypass front', async () => {
  const synthetic = ({ method }: { method: string }) => (method === 'session/new' ? { sessionId: 'same-native-id' } : {});
  const regular = replayRig([], 'jsonrpc', { pid: 4242, synthetic });
  const unattended = replayRig([], 'jsonrpc', { pid: 4243, synthetic });
  const adapter = new AgyAdapter({
    ...regular.deps,
    spawn: (cmd, args, opts) => (args.includes('--dangerously-skip-permissions') ? unattended : regular).deps.spawn(cmd, args, opts),
  });
  try {
    const readOnly = await adapter.open(openOpts({ permission: 'read_only', unattended: true }));
    const full = await adapter.open(
      openOpts({ sessionId: 'es_full' as SessionOpenOptions['sessionId'], permission: 'full_access', unattended: true }),
    );
    assert.equal(regular.spawns[0]?.args.includes('--dangerously-skip-permissions'), false);
    assert.equal(unattended.spawns[0]?.args.includes('--dangerously-skip-permissions'), true);
    assert.equal(readOnly.pid, 4242);
    assert.equal(full.pid, 4243);
    await adapter.close(full);
    assert.equal(unattended.transport.exited, true);
    assert.equal(regular.transport.exited, false);
    await adapter.send(readOnly, { text: 'Read status' });
    assert.equal(sent(regular.transport.written, 'session/prompt').length, 1);
  } finally {
    await adapter.shutdown();
  }
});

test('agy-cancel: session/cancel -> stopReason cancelled -> interrupted; session continues', async () => {
  const { a, h, evs, transport } = await rig('agy-cancel');
  await a.send(h, { text: 'node 47s' });
  await transport.idle();
  const ap = ofType(evs, 'approval_request')[0]!;
  assert.ok(isApprovalRaw(ap.rawInput) && ap.rawInput.kind === 'command');
  await a.respondApproval(h, ap.nativeRequestId, { decision: 'allow', scope: 'once' });
  await transport.idle();
  await a.interrupt(h);
  assert.deepEqual(transport.written.at(-1), { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: h.nativeId } });
  await transport.idle();
  assert.equal(ofType(evs, 'turn_end')[0]!.stopReason, 'interrupted');
  await a.send(h, { text: 'Reply with exactly: STILL-HERE' });
  await transport.idle();
  assert.equal(ofType(evs, 'turn_end')[1]!.stopReason, 'end_turn');
});

test('agy-compact: /compact prompt, confirmed by a later lower usage_update (21152 -> 17205)', async () => {
  const { a, h, evs, transport } = await rig('agy-compact');
  await a.send(h, { text: 'ORCHID paragraph' });
  await transport.idle();
  assert.equal(a.compactMode(h), 'native');
  await a.compact(h);
  assert.equal(dig(sent(transport.written, 'session/prompt').at(-1), 'params', 'prompt', 0, 'text'), '/compact');
  await transport.idle();
  assert.equal(ofType(evs, 'compacted').length, 0, 'no dedicated completion event: not confirmed yet');
  assert.equal(ofType(evs, 'turn_end')[1]!.totals, null);
  await a.send(h, { text: 'What is the project codename?' });
  await transport.idle();
  const c = ofType(evs, 'compacted')[0]!;
  assert.deepEqual([c.preTokens, c.postTokens, c.native], [21152, 17205, true]);
});

test('agy-mcp: stdio mcpServers injected; mcp_swarm_* permission auto-approved by host (audited)', async () => {
  const { a, h, evs, transport } = await rig('agy-mcp', {
    mcpServers: [{ name: 'swarm', command: '/usr/local/bin/node', args: ['shim.js'], env: { A: '1' } }],
    systemAppend: 'charter',
  });
  const p = asRecord(dig(sent(transport.written, 'session/new')[0], 'params'));
  assert.deepEqual(p.mcpServers, [{ name: 'swarm', command: '/usr/local/bin/node', args: ['shim.js'], env: [{ name: 'A', value: '1' }] }]);
  assert.deepEqual(p._meta, { antigravity: { systemPrompt: { append: 'charter' } } });
  await a.send(h, { text: 'Call spike_secret' });
  await transport.idle();
  const ap = ofType(evs, 'approval_request')[0]!;
  assert.ok(isApprovalRaw(ap.rawInput) && ap.rawInput.swarmTool && ap.rawInput.autoDecision?.decision === 'allow');
  const resp = transport.written.find((w) => w.id === 'jetski-acp-front:2');
  assert.deepEqual(resp?.result, { outcome: { outcome: 'selected', optionId: 'allow' } });
  assert.match(lastMessage(evs), /SPIKE-JHTHD7A4/);
});

test('agy-model: tier in modelId, server confirmation verified, unknown id rejected (-32602)', async () => {
  const { a, h, evs, transport } = await rig('agy-model', {}, { skippable: ['req:session/set_config_option'] });
  assert.equal(composeAgyModelId('gemini-4-neon', 'high'), 'gemini-4-neon-high');
  assert.equal(composeAgyModelId('gemini-4-neon-low', 'high'), 'gemini-4-neon-low');
  await a.send(h, { text: 'Reply with exactly: one' });
  await transport.idle();
  // The recording switched to neon/low via set_config_option (which we skip): the adapter must flag the mismatch
  // instead of trusting its own request.
  const mismatch = ofType(evs, 'error');
  assert.equal(mismatch.length, 1);
  assert.match(mismatch[0]!.message, /gemini-4-neon\/low/);
  await a.setModel(h, 'gemini-4-hydrogen', 'medium');
  await a.send(h, { text: 'Reply with exactly: two' });
  await transport.idle();
  assert.equal(ofType(evs, 'error').length, 1, 'second confirmation matches');
  await assert.rejects(a.setModel(h, 'gemini-4-nonexistent', 'high'), /Unknown model ID/);
});

test('agy-permission: request_permission allow_once / reject_once by native option ids', async () => {
  const { a, h, evs, transport } = await rig('agy-permission');
  await a.send(h, { text: 'two steps' });
  await transport.idle();
  const w = ofType(evs, 'approval_request')[0]!;
  assert.deepEqual(w.paths, ['/tmp/swarmide-spike-XXXX/allowed.txt']);
  assert.ok(isApprovalRaw(w.rawInput) && w.rawInput.kind === 'file_change' && !w.rawInput.autoDecision);
  await a.respondApproval(h, w.nativeRequestId, { decision: 'allow', scope: 'once' });
  assert.deepEqual(transport.written.at(-1)?.result, { outcome: { outcome: 'selected', optionId: 'allow' } });
  await transport.idle();
  const c = ofType(evs, 'approval_request')[1]!;
  assert.equal(c.command, 'touch denied.txt');
  await a.respondApproval(h, c.nativeRequestId, { decision: 'deny', message: 'no' });
  assert.deepEqual(transport.written.at(-1)?.result, { outcome: { outcome: 'selected', optionId: 'deny' } });
  await transport.idle();
  assert.equal(
    ofType(evs, 'tool_update')
      .filter((t) => t.toolCallId === c.toolCallId)
      .at(-1)!.status,
    'failed',
  );
  assert.equal(ofType(evs, 'turn_end')[0]!.stopReason, 'end_turn');
});

test('agy-readonly-default-deny (D2): mode default + host auto-rejects writes (second layer under native read-only)', async () => {
  const { a, h, evs, transport } = await rig('agy-readonly-default-deny', { permission: 'read_only' });
  assert.equal(dig(sent(transport.written, 'session/set_mode')[0], 'params', 'modeId'), 'default');
  assert.equal(transport.extra.length, 0);
  await a.send(h, { text: 'create ro.txt' });
  await transport.idle();
  const ap = ofType(evs, 'approval_request')[0]!;
  assert.ok(
    isApprovalRaw(ap.rawInput) && ap.rawInput.autoDecision?.decision === 'deny' && /只读成员/.test(ap.rawInput.autoDecision.reason),
  );
  const resp = transport.written.find((w) => w.id === 'jetski-acp-front:2');
  assert.deepEqual(resp?.result, { outcome: { outcome: 'selected', optionId: 'deny' } });
  assert.equal(ofType(evs, 'tool_update').at(-1)!.status, 'failed');
  assert.equal(ofType(evs, 'turn_end')[0]!.stopReason, 'end_turn');
});

for (const name of ['agy-readonly-plan', 'agy-readonly-plan-insist', 'agy-readonly-sandbox-plan']) {
  test(`${name}: plan mode is behavioural only (commands ran without any permission request) -> never used`, async () => {
    const { a, h, evs, transport } = await rig(name, { permission: 'read_only' });
    assert.equal(
      dig(sent(transport.written, 'session/set_mode')[0], 'params', 'modeId'),
      'default',
      'D2: read-only seats are pinned to mode default',
    );
    await a.send(h, { text: 'create ro.txt' });
    await transport.idle();
    assert.equal(ofType(evs, 'turn_end')[0]!.stopReason, 'end_turn');
    assert.equal(ofType(evs, 'approval_request').length, 0, 'recorded run under plan: the CLI never asked the host');
    if (name !== 'agy-readonly-plan-insist')
      assert.ok(
        ofType(evs, 'tool_call').some((t) => t.kind === 'execute' || t.kind === 'read' || t.kind === 'search'),
        'tools executed without approval',
      );
  });
}

test('agy-resume-load: falls back to session/load (history replay suppressed), memory kept', async () => {
  const { a, h, evs, transport } = await rig(
    'agy-resume-load',
    { resumeNativeId: '00000000-0000-4000-8000-000000000001' },
    { synthetic: (m) => (m.method === 'session/resume' ? undefined : {}) },
  );
  assert.equal(transport.extra[0]?.method, 'session/resume', 'tries resume (no replay) first');
  assert.equal(sent(transport.written, 'session/load').length, 1);
  assert.equal(ofType(evs, 'text_delta').length, 0, 'replayed history is not re-emitted as live output');
  await a.send(h, { text: 'What codeword?' });
  await transport.idle();
  assert.equal(lastMessage(evs), 'PEAR-31');
});

test('agy-resume-resume: session/resume continues without replay', async () => {
  const { a, h, evs, transport } = await rig('agy-resume-resume', { resumeNativeId: '00000000-0000-4000-8000-000000000001' });
  assert.equal(sent(transport.written, 'session/resume').length, 1);
  await a.send(h, { text: 'What codeword?' });
  await transport.idle();
  assert.equal(lastMessage(evs), 'PEAR-31');
});

test('agy-usage: `agy usage --json` -> per-group QuotaSnapshot (remaining inverted to used)', async () => {
  const raw = JSON.stringify(loadFixture('agy', 'agy-usage')[0]!.msg);
  const snaps = parseAgyUsage(raw, 1, 'Google AI Ultra');
  assert.deepEqual(
    snaps.map((s) => s.group),
    ['Gemini Models', 'Claude and GPT models'],
  );
  const g = snaps[0]!;
  assert.deepEqual(
    g.windows.map((w) => [w.name, w.windowMinutes]),
    [
      ['gemini-weekly', 10080],
      ['gemini-5h', 300],
    ],
  );
  assert.ok(Math.abs(g.windows[0]!.usedFraction! - (1 - 0.8957910537719727)) < 1e-9);
  assert.equal(g.windows[0]!.resetsAt, Date.parse('2026-12-08T08:47:31Z'));
  assert.equal(snaps[1]!.windows[1]!.status, 'allowed');
  // through the adapter (exec of the real CLI path is stubbed)
  const { a, execs } = await rig('agy-basics', {}, { execStdout: 'noise before json\n' + raw });
  const viaAdapter = await a.readQuota();
  assert.deepEqual(execs.at(-1)!.args, ['usage', '--json']);
  assert.equal(viaAdapter.length, 2);
  assert.notEqual(viaAdapter[0]!.windows[0]!.usedFraction, null);
});

test('agy: a BypassSandbox retry reaches the host marked as a sandbox escape', async () => {
  const setup = promptSetup();
  const sessionId = dig(setup.find((frame) => dig(frame.msg, 'result', 'sessionId'))?.msg, 'result', 'sessionId');
  const ask = (id: number, rawInput: object): Frame => ({
    dir: 'in',
    msg: {
      id,
      method: 'session/request_permission',
      params: {
        sessionId,
        toolCall: { toolCallId: `call-${id}`, name: 'run_command', kind: 'execute', title: 'curl https://example.com', rawInput },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
    },
  });
  const { deps, transport } = replayRig(
    [
      ...setup,
      promptRequest(51),
      ask(901, { BypassSandbox: true, CommandLine: 'curl https://example.com' }),
      ask(902, { BypassSandbox: false, CommandLine: 'ls' }),
    ],
    'jsonrpc',
  );
  const adapter = new AgyAdapter(deps);
  const events = collect(adapter);
  try {
    const handle = await adapter.open(openOpts({ modelId: 'gemini-4-hydrogen', effort: 'medium', permission: 'auto_edit' }));
    await adapter.send(handle, { text: 'fetch' });
    await transport.idle();
    const [escape, inside] = ofType(events, 'approval_request');
    assert.ok(isApprovalRaw(escape!.rawInput) && escape!.rawInput.sandboxEscape === true);
    assert.equal(escape!.title, '沙箱外执行 curl https://example.com');
    assert.ok(isApprovalRaw(inside!.rawInput) && inside!.rawInput.sandboxEscape === undefined);
  } finally {
    await adapter.shutdown();
  }
});

test('agy-plan: update_steps tool_call emits normalized plan (preserving tool_call) and deduplicates matching native plan', async () => {
  const setup = promptSetup();
  const sessionId = dig(setup.find((frame) => dig(frame.msg, 'result', 'sessionId'))?.msg, 'result', 'sessionId');
  const upd = (update: object): Frame => ({ dir: 'in', msg: { method: 'session/update', params: { sessionId, update } } });
  const { deps, transport } = replayRig(
    [
      ...setup,
      promptRequest(51),
      upd({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc_u1',
        name: 'update_steps',
        kind: 'other',
        title: 'update_steps',
        status: 'completed',
        rawInput: {
          steps: [
            { title: '调研', status: 'done' },
            { title: '编码', status: 'in_progress' },
          ],
        },
      }),
      upd({
        sessionUpdate: 'plan',
        entries: [
          { content: '调研', status: 'completed' },
          { content: '编码', status: 'in_progress' },
        ],
      }),
      upd({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc_u2',
        name: 'update_steps',
        kind: 'other',
        title: 'update_steps',
        status: 'completed',
        rawInput: {
          steps: [
            { title: '调研', status: 'done' },
            { title: '编码', status: 'done' },
          ],
        },
      }),
      { dir: 'in', msg: { id: 51, result: { stopReason: 'end_turn' } } },
      promptRequest(52),
      upd({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc_u3',
        name: 'update_steps',
        kind: 'other',
        title: 'update_steps',
        status: 'completed',
        rawInput: {
          steps: [
            { title: '调研', status: 'done' },
            { title: '编码', status: 'done' },
          ],
        },
      }),
      { dir: 'in', msg: { id: 52, result: { stopReason: 'end_turn' } } },
    ],
    'jsonrpc',
  );
  const adapter = new AgyAdapter(deps);
  const events = collect(adapter);
  try {
    const handle = await adapter.open(openOpts({ modelId: 'gemini-4-hydrogen', effort: 'medium', permission: 'auto_edit' }));
    await adapter.send(handle, { text: 'plan please' });
    await transport.idle();
    await adapter.send(handle, { text: 'new turn confirm same plan' });
    await transport.idle();
    const plans = ofType(events, 'plan');
    assert.equal(plans.length, 3, 'intra-turn duplicate deduped, while new turn re-emits identical checklist for stale refresh');
    assert.deepEqual(plans[0]!.entries, [
      { content: '调研', status: 'completed' },
      { content: '编码', status: 'in_progress' },
    ]);
    assert.deepEqual(plans[1]!.entries, [
      { content: '调研', status: 'completed' },
      { content: '编码', status: 'completed' },
    ]);
    assert.deepEqual(plans[2]!.entries, [
      { content: '调研', status: 'completed' },
      { content: '编码', status: 'completed' },
    ]);
    assert.equal(
      ofType(events, 'tool_call').filter((t) => t.name === 'update_steps').length,
      3,
      'update_steps tool_call events stay preserved',
    );
  } finally {
    await adapter.shutdown();
  }
});
