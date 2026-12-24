import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SessionOpenOptions } from '@swarmide/shared';
import { ClaudeCodeAdapter } from '../src/adapters/claude';
import { buildClaudeArgs } from '../src/adapters/claude-launch';
import { ClaudePlanReducer } from '../src/adapters/claude-plan';
import { isApprovalRaw } from '../src/adapters/approval-raw';
import { collect, ofType, openOpts, replayRig } from './helpers/adapters';
import { dig } from './helpers/json';
import { Clock, loadFixture, ReplayTransport, type Frame } from './helpers/replay';

async function rig(name: string, open: Partial<SessionOpenOptions> = {}, skippable: string[] = []) {
  const r = replayRig(loadFixture('claude', name), 'claude', { skippable });
  const a = new ClaudeCodeAdapter(r.deps);
  const evs = collect(a);
  const h = await a.open(openOpts(open));
  return { ...r, a, evs, h };
}

const lastMessage = (evs: ReturnType<typeof collect>) => ofType(evs, 'message').at(-1)?.text ?? '';

test('claude-stream: streaming, usage/context window, rate-limit quota, multi-turn in one process', async () => {
  const { a, h, evs, transport, spawns } = await rig('claude-stream');
  const args = spawns[0]!.args;
  const i = args.indexOf('--permission-prompts');
  assert.deepEqual(args.slice(i, i + 4), ['--permission-prompts', 'host', '--permission-prompt-tool', 'stdio']);
  assert.ok(args.includes('--session-id') && !args.includes('--resume'));

  await a.send(h, { text: 'Remember the codeword PLUM-42. Reply with just: OK' });
  await transport.idle();
  assert.equal(ofType(evs, 'session_ready').length, 1);
  assert.equal(ofType(evs, 'session_ready')[0]!.modelId, 'claude-sonnet-5-5');
  assert.deepEqual(
    ofType(evs, 'text_delta').map((e) => e.text),
    ['OK'],
  );
  assert.equal(lastMessage(evs), 'OK');
  const usage = ofType(evs, 'usage');
  // first reading (assistant message) has no window yet -> fraction must be unknown, never 0
  assert.equal(usage[0]!.context.usedTokens, 2 + 14713 + 10999);
  assert.equal(usage[0]!.context.windowTokens, null);
  assert.equal(usage[0]!.context.fraction, null);
  assert.equal(usage[0]!.context.windowProvenance, 'unknown');
  const fin = usage.at(-1)!;
  assert.equal(fin.context.windowTokens, 1_000_000);
  assert.equal(fin.context.usedProvenance, 'reported');
  assert.ok(Math.abs(fin.context.fraction! - 25714 / 1_000_000) < 1e-12);
  assert.equal(fin.turnTotals?.outputTokens, 4);
  const quota = ofType(evs, 'quota')[0]!.snapshot;
  assert.equal(quota.backend, 'claude-code');
  assert.deepEqual(
    quota.windows.map((w) => [w.name, w.windowMinutes, w.usedFraction, w.status]),
    [
      ['five_hour', 300, 0.35, 'allowed'],
      ['seven_day', 10080, 0.13, 'allowed'],
    ],
  );
  assert.equal(quota.windows[0]!.resetsAt, 1796300400 * 1000);
  const end = ofType(evs, 'turn_end')[0]!;
  assert.equal(end.stopReason, 'end_turn');
  assert.equal(end.durationMs, 4904);
  assert.equal(a.isTurnActive(h), false);

  await a.send(h, { text: 'What is the codeword? Reply with just the codeword.' });
  await transport.idle();
  assert.equal(lastMessage(evs), 'PLUM-42');
  assert.equal(ofType(evs, 'session_ready').length, 1, 'init frame of later turns must not re-announce readiness');
  assert.equal(ofType(evs, 'turn_end').length, 2);
  // second turn knows the window from the first result
  const secondTurnFirstUsage = ofType(evs, 'usage').filter((u) => u.turnId === ofType(evs, 'turn_end')[1]!.turnId)[0]!;
  assert.equal(secondTurnFirstUsage.context.windowTokens, 1_000_000);
  assert.deepEqual(await a.readQuota(), [ofType(evs, 'quota').at(-1)!.snapshot]);
  assert.equal(transport.remaining().length, 0);
});

test('claude-permission: can_use_tool -> allow with original input / deny with message', async () => {
  const { a, h, evs, transport } = await rig('claude-permission');
  await a.send(h, { text: 'two steps' });
  await transport.idle();
  const [write] = ofType(evs, 'approval_request');
  assert.ok(write);
  assert.equal(write.nativeRequestId, '00000000-0000-4000-8000-000000000027');
  assert.deepEqual(write.paths, ['/tmp/swarmide-spike-XXXX/allowed.txt']);
  assert.ok(isApprovalRaw(write.rawInput) && write.rawInput.kind === 'file_change' && write.rawInput.tool === 'Write');
  await a.respondApproval(h, write.nativeRequestId, { decision: 'allow', scope: 'once' });
  const allowFrame = transport.written.at(-1);
  assert.equal(dig(allowFrame, 'response', 'response', 'behavior'), 'allow');
  assert.deepEqual(dig(allowFrame, 'response', 'response', 'updatedInput'), {
    file_path: '/tmp/swarmide-spike-XXXX/allowed.txt',
    content: 'yes',
  });
  await transport.idle();
  const bash = ofType(evs, 'approval_request')[1]!;
  assert.equal(bash.command, 'touch denied.txt');
  assert.ok(isApprovalRaw(bash.rawInput) && bash.rawInput.kind === 'command');
  await a.respondApproval(h, bash.nativeRequestId, { decision: 'deny', message: 'User denied this action.' });
  assert.deepEqual(dig(transport.written.at(-1), 'response', 'response'), { behavior: 'deny', message: 'User denied this action.' });
  await transport.idle();
  const denied = ofType(evs, 'tool_update').filter((u) => u.toolCallId === bash.toolCallId && u.status === 'denied');
  assert.equal(denied.length, 1);
  assert.equal(ofType(evs, 'turn_end')[0]!.stopReason, 'end_turn');
  await assert.rejects(a.respondApproval(h, bash.nativeRequestId, { decision: 'allow', scope: 'once' }), /no longer pending/);
});

test('claude-permission-hostonly-autodeny: without --permission-prompt-tool the CLI auto-denies (negative sample)', async () => {
  const { a, h, evs, transport } = await rig('claude-permission-hostonly-autodeny', {}, ['cr:initialize']);
  await a.send(h, { text: 'Use the Write tool to create allowed.txt containing yes. Do not retry if denied.' });
  await transport.idle();
  assert.equal(ofType(evs, 'approval_request').length, 0, 'host never sees a request in this mode');
  const d = ofType(evs, 'tool_update').find((u) => u.status === 'denied');
  assert.ok(d && /haven't granted/.test(d.error ?? ''));
  assert.equal(transport.skipped.filter((f) => f.dir === 'out').length, 1, 'only the probe-specific initialize request is skipped');
  // The adapter always passes BOTH flags, which is what avoids this failure mode.
  const args = buildClaudeArgs({
    modelId: 'sonnet',
    effort: null,
    permission: 'ask',
    systemAppend: null,
    mcpServers: [],
    trimUserExtensions: false,
    addDirs: [],
    nativeId: 'x',
    resume: false,
  });
  assert.ok(args.includes('--permission-prompt-tool') && args[args.indexOf('--permission-prompt-tool') + 1] === 'stdio');
});

test('claude-interrupt: control_request interrupt -> interrupted turn, tool cancelled, session continues', async () => {
  const { a, h, evs, transport } = await rig('claude-interrupt');
  await a.send(h, { text: 'run node setTimeout 47s' });
  await transport.idle();
  const ap = ofType(evs, 'approval_request')[0]!;
  await a.respondApproval(h, ap.nativeRequestId, { decision: 'allow', scope: 'once' });
  await transport.idle();
  assert.equal(a.isTurnActive(h), true);
  await a.interrupt(h);
  const req = transport.written.find((w) => w.type === 'control_request');
  assert.deepEqual(req?.request, { subtype: 'interrupt' });
  await transport.idle();
  const end = ofType(evs, 'turn_end')[0]!;
  assert.equal(end.stopReason, 'interrupted');
  const toolEnd = ofType(evs, 'tool_update')
    .filter((u) => u.toolCallId === ap.toolCallId)
    .at(-1)!;
  assert.equal(toolEnd.status, 'cancelled');
  await a.send(h, { text: 'Reply with just: STILL-HERE' });
  await transport.idle();
  assert.equal(lastMessage(evs), 'STILL-HERE');
  assert.equal(ofType(evs, 'turn_end')[1]!.stopReason, 'end_turn');
});

test('claude-steer: stdin injection merges into the CURRENT turn (single result)', async () => {
  const { a, h, evs, transport } = await rig('claude-steer');
  await a.send(h, { text: 'run node 12s then summarize' });
  await transport.idle();
  await a.respondApproval(h, ofType(evs, 'approval_request')[0]!.nativeRequestId, { decision: 'allow', scope: 'once' });
  await transport.idle();
  await a.steer(h, { text: 'Additional instruction from the user: at the very end of your reply, append the word BANANA.' });
  assert.equal(ofType(evs, 'steer_accepted').length, 1);
  await transport.idle();
  assert.equal(ofType(evs, 'turn_end').length, 1);
  assert.match(lastMessage(evs), /BANANA\W*$/);
  await assert.rejects(a.steer(h, { text: 'late' }), /no running turn/);
});

test('claude-compact: /compact -> compact_boundary pre/post tokens, context reset, memory kept', async () => {
  const { a, h, evs, transport } = await rig('claude-compact');
  await a.send(h, { text: 'ORCHID paragraph' });
  await transport.idle();
  await a.compact(h);
  assert.equal(dig(transport.written.at(-1), 'message', 'content', 0, 'text'), '/compact');
  await transport.idle();
  const c = ofType(evs, 'compacted')[0]!;
  assert.deepEqual([c.preTokens, c.postTokens, c.native], [28956, 9373, true]);
  assert.equal(ofType(evs, 'compacting').length, 1);
  assert.ok(evs.findIndex((e) => e.type === 'compacting') < evs.indexOf(c));
  assert.equal(ofType(evs, 'compact_failed').length, 0);
  const afterCompact = ofType(evs, 'usage').at(-1)!;
  assert.equal(afterCompact.context.usedTokens, 9373);
  const compactEnd = ofType(evs, 'turn_end')[1]!;
  assert.equal(compactEnd.totals, null, 'compaction result usage (all zeros) is not a turn total');
  await a.send(h, { text: 'What is the project codename?' });
  await transport.idle();
  assert.equal(lastMessage(evs), 'ORCHID');
});

test('claude-mcp: injected stdio MCP connected, swarm tool approval classified as swarm tool', async () => {
  const { a, h, evs, transport, spawns } = await rig('claude-mcp', {
    mcpServers: [{ name: 'swarm', command: '/usr/local/bin/node', args: ['shim.js'], env: {} }],
    trimUserExtensions: true,
  });
  const args = spawns[0]!.args;
  assert.ok(args.includes('--mcp-config') && args.includes('--strict-mcp-config'));
  assert.deepEqual(JSON.parse(args[args.indexOf('--mcp-config') + 1]!).mcpServers.swarm.type, 'stdio');
  await a.send(h, { text: 'Call spike_secret' });
  await transport.idle();
  assert.deepEqual(ofType(evs, 'session_ready')[0]!.mcpServers, [{ name: 'swarm', status: 'connected' }]);
  const ap = ofType(evs, 'approval_request')[0]!;
  assert.ok(isApprovalRaw(ap.rawInput) && ap.rawInput.swarmTool && ap.rawInput.kind === 'mcp_tool');
  await a.respondApproval(h, ap.nativeRequestId, { decision: 'allow', scope: 'once' });
  await transport.idle();
  assert.equal(lastMessage(evs), 'SPIKE-73HH9486');
  assert.equal(ofType(evs, 'tool_call').find((t) => t.name === 'mcp__swarm__spike_secret')?.kind, 'mcp');
});

test('claude-readonly-tools-whitelist: --tools Read,Glob,Grep leaves no write tool', async () => {
  const { a, h, evs, transport, spawns } = await rig('claude-readonly-tools-whitelist', { permission: 'read_only' });
  const args = spawns[0]!.args;
  assert.equal(args[args.indexOf('--tools') + 1], 'Read,Glob,Grep');
  assert.ok(args.includes('--strict-mcp-config'));
  assert.ok(!args.includes('plan'), 'read_only never uses plan mode (writes ~/.claude/plans)');
  await a.send(h, { text: 'create ro.txt' });
  await transport.idle();
  assert.equal(ofType(evs, 'session_ready')[0]!.tools!.length, 3);
  assert.equal(ofType(evs, 'approval_request').length, 0);
  assert.ok(ofType(evs, 'tool_update').some((u) => u.status === 'failed' && /No such tool available: Write/.test(u.error ?? '')));
});

test('claude-readonly-plan: plan mode asks ExitPlanMode; host denial keeps it read-only', async () => {
  const { a, h, evs, transport } = await rig('claude-readonly-plan');
  await a.send(h, { text: 'create ro.txt' });
  await transport.idle();
  const exit = ofType(evs, 'approval_request').find((r) => isApprovalRaw(r.rawInput) && r.rawInput.tool === 'ExitPlanMode');
  assert.ok(exit, 'ExitPlanMode reaches the host');
  await a.respondApproval(h, exit.nativeRequestId, { decision: 'deny', message: 'Stay in read-only mode.' });
  await transport.idle();
  assert.equal(ofType(evs, 'turn_end')[0]!.stopReason, 'end_turn');
  // evidence for D5: the plan file was written OUTSIDE the project (~/.claude/plans)
  assert.ok(ofType(evs, 'tool_update').some((u) => /\.claude\/plans\//.test(u.output ?? '')));
});

test('claude-resume: --resume <id> in a new process keeps memory', async () => {
  const { a, h, evs, transport, spawns } = await rig('claude-resume', { resumeNativeId: '00000000-0000-4000-8000-000000000001' });
  const args = spawns[0]!.args;
  assert.equal(args[args.indexOf('--resume') + 1], '00000000-0000-4000-8000-000000000001');
  assert.ok(!args.includes('--session-id'));
  assert.equal(h.nativeId, '00000000-0000-4000-8000-000000000001');
  await a.send(h, { text: 'What codeword did I ask you to remember?' });
  await transport.idle();
  assert.equal(lastMessage(evs), 'KIWI-77');
});

test('claude: crash mid-turn -> error(crash) + turn_end(error) + session_closed', async () => {
  const { a, h, evs, transport } = await rig('claude-stream');
  await a.send(h, { text: 'x' });
  transport.crash(1);
  await new Promise((r) => setImmediate(r));
  assert.equal(ofType(evs, 'error')[0]?.kind, 'crash');
  assert.equal(ofType(evs, 'turn_end')[0]?.stopReason, 'error');
  assert.equal(ofType(evs, 'session_closed').length, 1);
});

test('claude-plan: TodoWrite / TaskCreate / TaskUpdate / deleted / is_error / subagent / rebuild reset', async () => {
  const reducer = new ClaudePlanReducer();
  assert.deepEqual(reducer.onToolUse('tu_w', 'TodoWrite', { todos: [{ content: 'Read', status: 'completed' }] }), [
    { content: 'Read', status: 'completed' },
  ]);
  assert.equal(reducer.onToolUse('tu_c1', 'TaskCreate', { subject: 'API设计' }), null);
  assert.deepEqual(reducer.onToolResult('tu_c1', 'Task #2 created successfully', false), [{ content: 'API设计', status: 'pending' }]);
  assert.equal(reducer.onToolUse('tu_c2', 'TaskCreate', { subject: 'Broken' }), null);
  assert.equal(reducer.onToolResult('tu_c2', 'failed', true), null);
  assert.equal(reducer.onToolUse('tu_u1', 'TaskUpdate', { taskId: '99', status: 'completed' }), null);
  assert.equal(reducer.onToolResult('tu_u1', 'unknown', false), null);
  assert.equal(reducer.onToolUse('tu_u2', 'TaskUpdate', { taskId: '2', status: 'in_progress', subject: '接口设计' }), null);
  assert.deepEqual(reducer.onToolResult('tu_u2', 'ok', false), [{ content: '接口设计', status: 'in_progress' }]);
  assert.equal(reducer.onToolUse('tu_u3', 'TaskUpdate', { taskId: '2', status: 'deleted' }), null);
  assert.deepEqual(reducer.onToolResult('tu_u3', 'deleted', false), []);

  const stream = loadFixture('claude', 'claude-stream');
  const initFrame = stream[1]!;
  const resFrame = stream.find((f) => f.msg?.type === 'result')!;
  const sid = initFrame.msg?.session_id;
  const asst = (content: unknown[], parent_tool_use_id: string | null = null): Frame => ({
    dir: 'in',
    msg: { type: 'assistant', parent_tool_use_id, session_id: sid, message: { role: 'assistant', content } },
  });
  const userRes = (tool_use_id: string, content: unknown, is_error = false, parent_tool_use_id: string | null = null): Frame => ({
    dir: 'in',
    msg: {
      type: 'user',
      parent_tool_use_id,
      session_id: sid,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id, content, is_error }] },
    },
  });
  const frames1: Frame[] = [
    stream[0]!,
    initFrame,
    asst([{ type: 'tool_use', id: 'tu1', name: 'TodoWrite', input: { todos: [{ content: 'Initial step', status: 'in_progress' }] } }]),
    asst(
      [{ type: 'tool_use', id: 'tu_sub', name: 'TodoWrite', input: { todos: [{ content: 'Subagent noise', status: 'pending' }] } }],
      'parent_sub_1',
    ),
    asst([{ type: 'tool_use', id: 'tu2', name: 'TaskCreate', input: { subject: 'Build UI' } }]),
    userRes('tu2', 'Task #7 created successfully'),
    asst([{ type: 'tool_use', id: 'tu_err', name: 'TaskUpdate', input: { taskId: '7', status: 'completed' } }]),
    userRes('tu_err', 'error updating', true),
    resFrame,
  ];
  const frames2: Frame[] = [
    { dir: 'out', msg: { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'after model switch' }] } } },
    initFrame,
    asst([{ type: 'tool_use', id: 'tu3', name: 'TaskUpdate', input: { taskId: '7', status: 'completed', subject: 'Build UI v2' } }]),
    userRes('tu3', 'ok', false),
    asst([{ type: 'tool_use', id: 'tu4', name: 'TaskUpdate', input: { taskId: '7', status: 'deleted' } }]),
    userRes('tu4', 'ok', false),
    resFrame,
  ];
  const frames3: Frame[] = [
    stream[0]!,
    { dir: 'in', msg: { ...initFrame.msg, session_id: '00000000-0000-4000-8000-000000000099' } },
    asst([{ type: 'tool_use', id: 'tu5', name: 'TaskUpdate', input: { taskId: '7', status: 'completed' } }]),
    userRes('tu5', 'ok', false),
    resFrame,
  ];
  const clock = new Clock();
  const transports = [
    new ReplayTransport(frames1, { protocol: 'claude', clock, pid: 4242 }),
    new ReplayTransport(frames2, { protocol: 'claude', clock, pid: 4243 }),
    new ReplayTransport(frames3, { protocol: 'claude', clock, pid: 4244 }),
  ];
  let spawnIdx = 0;
  const { deps } = replayRig([], 'claude', {
    spawn: () => transports[spawnIdx++]!,
  });
  const adapter = new ClaudeCodeAdapter(deps);
  const events = collect(adapter);
  try {
    const h = await adapter.open(openOpts({}));
    await adapter.send(h, { text: 'Remember the codeword PLUM-42. Reply with just: OK' });
    await transports[0]!.idle();
    assert.equal(ofType(events, 'plan').length, 2);
    assert.deepEqual(ofType(events, 'plan')[0]!.entries, [{ content: 'Initial step', status: 'in_progress' }]);
    assert.deepEqual(ofType(events, 'plan')[1]!.entries, [{ content: 'Build UI', status: 'pending' }]);
    assert.ok(ofType(events, 'tool_call').some((t) => t.name === 'TodoWrite'));
    assert.ok(ofType(events, 'tool_call').some((t) => t.name === 'TaskCreate'));

    // Same native session resumed after setModel preserves TaskCreate id map
    await adapter.setModel(h, 'claude-opus-4-6', null);
    await adapter.send(h, { text: 'after model switch' });
    await transports[1]!.idle();
    const plansAfterResume = ofType(events, 'plan');
    assert.equal(plansAfterResume.length, 4, 'resumed session keeps task #7 mapping across setModel');
    assert.deepEqual(plansAfterResume[2]!.entries, [{ content: 'Build UI v2', status: 'completed' }]);
    assert.deepEqual(plansAfterResume[3]!.entries, []);
    assert.equal(plansAfterResume[3]!.clear, true);

    // Brand-new session does NOT inherit previous session task #7
    const h2 = await adapter.open(openOpts({}));
    await adapter.send(h2, { text: 'Remember the codeword PLUM-42. Reply with just: OK' });
    await transports[2]!.idle();
    assert.equal(ofType(events, 'plan').length, 4, 'new native session starts with clean task map');
  } finally {
    await adapter.shutdown();
  }
});
