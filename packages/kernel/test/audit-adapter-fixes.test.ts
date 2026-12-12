import assert from 'node:assert/strict';
import test from 'node:test';
import type { ApprovalRequest, AssignmentId, Seat, Task } from '@swarmide/shared';
import { AgyAdapter } from '../src/adapters/agy';
import type { ApprovalRaw } from '../src/adapters/approval-raw';
import { ClaudeCodeAdapter } from '../src/adapters/claude';
import { buildClaudeArgs, CLAUDE_DISALLOWED_TOOLS } from '../src/adapters/claude-launch';
import { emptyCharter } from '../src/db/store';
import { createKernel } from '../src/kernel';
import { toolsForSeat } from '../src/mcp/tools';
import { evaluatePolicy, isSandboxEscapeInput, withSessionHints } from '../src/orchestrator/policy';
import { buildSystemPrompt } from '../src/orchestrator/prompts';
import { collect, ofType, openOpts, replayRig, waitFor } from './helpers/adapters';
import { hireSeats, makeFakeAdapters } from './helpers/flow';
import { memoryKernel } from './helpers/kernel';
import { dig } from './helpers/json';
import { loadFixture, type Frame } from './helpers/replay';

const BASE_CLAUDE_ARGS = {
  modelId: 'sonnet',
  effort: null,
  systemAppend: null,
  mcpServers: [],
  trimUserExtensions: false,
  addDirs: [],
  nativeId: 'sess-1',
  resume: false,
};

const SAMPLE_TASK: Task = {
  id: 'tsk_audit' as Task['id'],
  title: '审计回归',
  projectId: null,
  projectDir: null,
  status: 'active',
  contract: null,
  integrationBranch: null,
  baseSha: null,
  leadSeatId: 'seat_lead' as Seat['id'],
  createdAt: 0 as Task['createdAt'],
  updatedAt: 0 as Task['updatedAt'],
};

const SAMPLE_SEAT: Seat = {
  id: SAMPLE_TASK.leadSeatId,
  taskId: SAMPLE_TASK.id,
  handle: '成员',
  role: 'lead',
  roleCategory: 'lead',
  access: 'write',
  charter: emptyCharter(),
  model: { backend: 'claude-code', modelId: 'sonnet', effort: null },
  permission: 'auto_edit',
  lifecycle: 'active',
  runtime: 'idle',
  checks: [],
  currentSessionId: null,
  worktree: null,
  lastReadSeq: null,
  statusReason: null,
  createdAt: SAMPLE_TASK.createdAt,
  dismissedAt: null,
};

test('Claude Code args always disable overlapping built-in orchestration/question tools while keeping plan tools and deduplicating custom disallowedTools', async () => {
  const expected = ['AskUserQuestion', 'Agent', 'Task', 'SendMessage', 'ListAgents', 'EnterWorktree', 'ExitWorktree'];
  assert.deepEqual([...CLAUDE_DISALLOWED_TOOLS], expected);
  for (const planTool of ['TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskStop']) {
    assert.equal(CLAUDE_DISALLOWED_TOOLS.includes(planTool), false, `must not disable ${planTool}`);
  }
  for (const permission of ['ask', 'auto_edit', 'full_access', 'read_only'] as const) {
    const args = buildClaudeArgs({ ...BASE_CLAUDE_ARGS, permission });
    const idx = args.indexOf('--disallowedTools');
    assert.ok(idx >= 0, `missing --disallowedTools for ${permission}`);
    assert.equal(args[idx + 1], expected.join(','));
    assert.equal(args.filter((a) => a === '--disallowedTools').length, 1);
  }

  const merged = buildClaudeArgs({
    ...BASE_CLAUDE_ARGS,
    permission: 'auto_edit',
    disallowedTools: ['WebFetch', 'AskUserQuestion', 'Agent', 'WebSearch'],
  });
  const idx = merged.indexOf('--disallowedTools');
  assert.equal(merged.filter((a) => a === '--disallowedTools').length, 1);
  assert.equal(merged[idx + 1], [...expected, 'WebFetch', 'WebSearch'].join(','));

  const rig = replayRig(loadFixture('claude', 'claude-stream'), 'claude');
  const adapter = new ClaudeCodeAdapter(rig.deps);
  const h = await adapter.open(openOpts({ permission: 'auto_edit' }));
  try {
    const spawnArgs = rig.spawns[0]!.args;
    const spawnIdx = spawnArgs.indexOf('--disallowedTools');
    assert.ok(spawnIdx >= 0);
    const spawned = spawnArgs[spawnIdx + 1]?.split(',') ?? [];
    for (const tool of expected) assert.ok(spawned.includes(tool), `missing ${tool} in spawn args`);
  } finally {
    await adapter.close(h);
  }
});

test('system prompts require swarm MCP ask_user and forbid CLI built-in ask_question / AskUserQuestion for lead and members', () => {
  const cases: Array<{ seat: Seat; label: string }> = [
    { seat: { ...SAMPLE_SEAT, role: 'lead', access: 'write' }, label: 'lead' },
    { seat: { ...SAMPLE_SEAT, role: 'member', access: 'write' }, label: 'write member' },
    { seat: { ...SAMPLE_SEAT, role: 'member', access: 'read' }, label: 'read member' },
  ];
  for (const c of cases) {
    const prompt = buildSystemPrompt(SAMPLE_TASK, c.seat, null);
    assert.match(prompt, /swarm MCP 的 ask_user/, c.label);
    assert.match(prompt, /ask_question/, c.label);
    assert.match(prompt, /AskUserQuestion/, c.label);
  }
});

test('P1-3: AGY BypassSandbox is detected as sandboxEscape, blocked from auto-approve, task allowlist, and batch approval', async (t) => {
  assert.equal(isSandboxEscapeInput({ BypassSandbox: true }), true);
  assert.equal(isSandboxEscapeInput({ dangerouslyDisableSandbox: true }), true);
  assert.equal(isSandboxEscapeInput({ BypassSandbox: false }), false);
  assert.equal(isSandboxEscapeInput({ command: 'ls' }), false);
  assert.equal(isSandboxEscapeInput(null), false);

  const agyEscapeRaw: ApprovalRaw = {
    tool: 'run_command',
    kind: 'command',
    swarmTool: false,
    input: { CommandLine: 'ls', BypassSandbox: true },
    sandboxEscape: true,
  };
  const policyDec = evaluatePolicy({
    permission: 'auto_edit',
    charter: { ...emptyCharter(), autoApproveCommands: ['ls *'] },
    writableRoot: '/wt/seat',
    cwd: '/wt/seat',
    raw: agyEscapeRaw,
    command: 'ls',
    paths: [],
  });
  assert.equal(policyDec.action, 'ask');
  assert.match(policyDec.reason, /沙箱外执行/);

  // Defense-in-depth: even if sandboxEscape flag was omitted on ApprovalRaw, BypassSandbox in raw.input still forces ask.
  const withoutFlagDec = evaluatePolicy({
    permission: 'auto_edit',
    charter: { ...emptyCharter(), autoApproveCommands: ['ls *'] },
    writableRoot: '/wt/seat',
    cwd: '/wt/seat',
    raw: { tool: 'run_command', kind: 'command', swarmTool: false, input: { CommandLine: 'ls', BypassSandbox: true } },
    command: 'ls',
    paths: [],
  });
  assert.equal(withoutFlagDec.action, 'ask');
  assert.match(withoutFlagDec.reason, /沙箱外执行/);

  const baseReq = {
    id: 'apr_1',
    taskId: 'tsk_1',
    seatId: 'seat_1',
    sessionId: 'ses_1',
    backend: 'antigravity',
    nativeRequestId: 'nr_1',
    kind: 'command',
    title: '沙箱外执行 ls',
    command: 'ls',
    paths: [],
    cwd: '/wt',
    hardGate: false,
    state: 'pending',
    decidedBy: null,
    createdAt: 1,
    decidedAt: null,
  } as unknown as ApprovalRequest;
  const hinted = withSessionHints({ ...baseReq, rawInput: { CommandLine: 'ls', BypassSandbox: true } });
  assert.equal(hinted.sandboxEscape, true);
  assert.equal(hinted.sessionPattern, null);
  assert.match(hinted.sessionDisabledReason ?? '', /沙箱外执行/);

  // End-to-end through ApprovalDesk: never auto-approved, skipped by batch allow, never persisted to session allowlist.
  const adapters = makeFakeAdapters();
  adapters.antigravity.autoFinish = false;
  const k = await createKernel({ dbPath: ':memory:', startMcp: false, adapters });
  t.after(async () => {
    await k.close();
  });

  const notices: string[] = [];
  k.orchestrator.onEvent((name, payload) => {
    if (name === 'kernel/notice') notices.push((payload as { message: string }).message);
  });

  const { task } = await k.orchestrator.createTask({
    title: 'AGY 沙箱逃逸回归',
    projectDir: null,
    lead: { backend: 'antigravity', modelId: 'gemini-4-neon', effort: null },
    permission: 'auto_edit',
  });
  const escapeRequest = (sent: { handle: { sessionId: string }; turnId: string | null }, id: string) =>
    adapters.antigravity.emitEvent({
      type: 'approval_request',
      sessionId: sent.handle.sessionId as never,
      backend: 'antigravity',
      turnId: sent.turnId as never,
      at: Date.now(),
      nativeRequestId: id,
      toolCallId: 'tc_1',
      title: '沙箱外执行 run_command',
      command: 'ls',
      paths: [],
      rawInput: agyEscapeRaw,
      options: [
        { id: 'allow', kind: 'allow_once', label: '允许' },
        { id: 'deny', kind: 'reject_once', label: '拒绝' },
      ],
    });

  // A member's escape is denied on the spot with the request channel; nothing waits for the user.
  const [dev] = await hireSeats(k.orchestrator, task.id, task.leadSeatId, [
    { handle: '开发', access: 'write', backend: 'antigravity', modelId: 'gemini-4-neon' },
  ]);
  await k.orchestrator.handleMcpTool({ taskId: task.id, seatId: task.leadSeatId, role: 'lead' }, 'board_post', {
    to: ['开发'],
    text: '执行命令',
  });
  const turnOf = (seatId: string) => {
    const sid = k.store.tasks.getSeat(task.id, seatId as never)?.currentSessionId;
    return adapters.antigravity.sent.find((x) => x.handle.sessionId === sid);
  };
  await waitFor(() => Boolean(turnOf(dev!.id)), 'member turn started');
  const memberTurn = turnOf(dev!.id)!;
  escapeRequest(memberTurn, 'agy_member_escape');
  await waitFor(() => adapters.antigravity.approvalAnswers.length === 1, 'member escape answered');
  assert.equal(adapters.antigravity.approvalAnswers[0]!.decision.decision, 'deny');
  assert.match((adapters.antigravity.approvalAnswers[0]!.decision as { message?: string }).message ?? '', /request_command/);
  assert.deepEqual(k.store.workflow.pendingApprovals(task.id), []);
  await waitFor(() => k.store.workflow.approvalsOfSeat(task.id, dev!.id).at(-1)?.state === 'denied', 'member denial recorded');
  adapters.antigravity.finish(memberTurn.handle);

  // The lead's own escape still waits for the user and keeps the batch / allowlist guards.
  if (!turnOf(task.leadSeatId))
    k.orchestrator.sendMessage({ taskId: task.id, text: '主控执行命令', mentions: [], focusSeatId: null, clientMessageId: 'lead_escape' });
  await waitFor(() => Boolean(turnOf(task.leadSeatId)), 'lead turn started');
  const sent = turnOf(task.leadSeatId)!;
  escapeRequest(sent, 'agy_escape_1');

  const pending = k.store.workflow.pendingApprovals(task.id);
  assert.equal(pending.length, 1, 'BypassSandbox retry must remain pending, never auto-approved');
  const apr = pending[0]!;

  const batch = await k.orchestrator.approvals.respondBatch([apr.id], { decision: 'allow', scope: 'once' });
  assert.equal(batch.length, 1);
  assert.equal(batch[0]!.ok, false);
  assert.equal(batch[0]!.skipped, 'sandbox_escape');
  assert.equal(k.store.workflow.getApproval(apr.id)?.state, 'pending');

  const decided = await k.orchestrator.approvals.respond(apr.id, { decision: 'allow', scope: 'session' });
  assert.equal(decided.state, 'approved');
  assert.equal(decided.sandboxEscape, true);
  assert.deepEqual(k.orchestrator.listTaskAllowlist(task.id), [], 'BypassSandbox must never be added to task allowlist');
  assert.ok(notices.some((m) => m.includes('「本任务允许」未生效') && m.includes('沙箱外执行')));
  adapters.antigravity.finish(sent.handle);
});

test('P1-4: AGY composite modelId usage_update reports configuredModelId and updates session context in NormIngest', async (t) => {
  const basics = loadFixture('agy', 'agy-basics');
  const setup = basics.slice(
    0,
    basics.findIndex((frame) => frame.msg?.method === 'session/prompt'),
  );
  const sessionId = dig(setup.find((frame) => dig(frame.msg, 'result', 'sessionId'))?.msg, 'result', 'sessionId');
  const update = (sessionUpdate: string, body: object): Frame => ({
    dir: 'in',
    msg: { method: 'session/update', params: { sessionId, update: { sessionUpdate, ...body } } },
  });

  // 1. Direct adapter test: composite modelId ('gemini-4-hydrogen-medium', effort: null) and setModel to another composite ID
  const compositeRig = replayRig(
    [
      ...setup,
      { dir: 'out', msg: { id: 10, method: 'session/prompt' } },
      update('usage_update', { used: 12345, size: 1048576 }),
      { dir: 'in', msg: { id: 10, result: { stopReason: 'end_turn' } } },
      { dir: 'out', msg: { id: 11, method: 'session/set_model' } },
      { dir: 'in', msg: { id: 11, result: {} } },
      { dir: 'out', msg: { id: 12, method: 'session/prompt' } },
      update('usage_update', { used: 23456, size: 1048576 }),
      { dir: 'in', msg: { id: 12, result: { stopReason: 'end_turn' } } },
    ],
    'jsonrpc',
  );
  const agy = new AgyAdapter(compositeRig.deps);
  const evs = collect(agy);
  const h = await agy.open(openOpts({ modelId: 'gemini-4-hydrogen-medium', effort: null }));
  try {
    await agy.send(h, { text: 'turn 1' });
    await compositeRig.transport.idle();
    const u1 = ofType(evs, 'usage')[0]!;
    assert.equal(u1.modelId, 'gemini-4-hydrogen-medium');
    assert.equal(u1.context.usedTokens, 12345);

    await agy.setModel(h, 'gemini-4-neon-high', null);
    await agy.send(h, { text: 'turn 2' });
    await compositeRig.transport.idle();
    const u2 = ofType(evs, 'usage')[1]!;
    assert.equal(u2.modelId, 'gemini-4-neon-high');
    assert.equal(u2.context.usedTokens, 23456);
  } finally {
    await agy.close(h);
  }

  // 2. Direct adapter test: base modelId + effort ('gemini-4-hydrogen', effort: 'medium') keeps base configuredModelId
  const baseRig = replayRig(
    [
      ...setup,
      { dir: 'out', msg: { id: 20, method: 'session/prompt' } },
      update('usage_update', { used: 8888, size: 1048576 }),
      { dir: 'in', msg: { id: 20, result: { stopReason: 'end_turn' } } },
    ],
    'jsonrpc',
  );
  const agyBase = new AgyAdapter(baseRig.deps);
  const baseEvs = collect(agyBase);
  const hBase = await agyBase.open(openOpts({ modelId: 'gemini-4-hydrogen', effort: 'medium' }));
  try {
    await agyBase.send(hBase, { text: 'turn 1' });
    await baseRig.transport.idle();
    assert.equal(ofType(baseEvs, 'usage')[0]!.modelId, 'gemini-4-hydrogen');
  } finally {
    await agyBase.close(hBase);
  }

  // 3. End-to-end through createKernel + NormIngest with real AgyAdapter on composite modelId
  const e2eRig = replayRig(
    [
      ...setup,
      { dir: 'out', msg: { id: 30, method: 'session/prompt' } },
      update('usage_update', { used: 42000, size: 1048576 }),
      update('agent_message_chunk', { content: { type: 'text', text: 'ok' } }),
      { dir: 'in', msg: { id: 30, result: { stopReason: 'end_turn' } } },
    ],
    'jsonrpc',
  );
  const adapters = makeFakeAdapters();
  const realAgy = new AgyAdapter(e2eRig.deps);
  const k = await createKernel({
    dbPath: ':memory:',
    startMcp: false,
    adapters: { ...adapters, antigravity: realAgy },
  });
  t.after(async () => {
    await k.close();
  });

  const { task } = await k.orchestrator.createTask({
    title: 'AGY 组合模型上下文遥测',
    projectDir: null,
    lead: { backend: 'antigravity', modelId: 'gemini-4-hydrogen-medium', effort: null },
    permission: 'full_access',
  });
  await k.orchestrator.sendMessage({
    taskId: task.id,
    text: 'hello',
    attachments: [],
    mentions: [],
    focusSeatId: null,
    clientMessageId: 'msg_agy_1',
  });
  await waitFor(() => {
    const seat = k.store.tasks.getSeat(task.id, task.leadSeatId);
    const sess = seat?.currentSessionId ? k.store.runtime.getSession(seat.currentSessionId) : null;
    return sess?.context?.usedTokens === 42000;
  }, 'composite AGY modelId context updated in NormIngest');
  const seat = k.store.tasks.getSeat(task.id, task.leadSeatId)!;
  const sess = k.store.runtime.getSession(seat.currentSessionId!)!;
  assert.equal(sess.model.modelId, 'gemini-4-hydrogen-medium');
  assert.equal(sess.context?.usedTokens, 42000);
  assert.equal(sess.context?.windowTokens, 1048576);
});

test('P2: check_resources wording uses execution scorecards and board_read deduplicates check failures, dispute, and integration checks', async (t) => {
  const checkResources = toolsForSeat({ role: 'lead' }).find((tool) => tool.name === 'check_resources')!;
  assert.ok(checkResources.description.includes('execution scorecards'));
  assert.ok(!checkResources.description.includes('empirical profiles'));
  // Size is guarded by the lead prompt + tool budget in prompt-tool-budget.test.ts, not a per-tool cap that forces terse wording.

  const k = await memoryKernel(t);
  const { task } = await k.orchestrator.createTask({
    title: 'board_read 去重回归',
    projectDir: null,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'full_access',
  });
  const leadCtx = { taskId: task.id, seatId: task.leadSeatId, role: 'lead' as const };
  const [dev] = await hireSeats(k.orchestrator, task.id, task.leadSeatId, [
    { handle: '开发', access: 'write', backend: 'codex', modelId: 'gpt-5' },
  ]);
  const aid = 'asg_dedup' as AssignmentId;
  const sha = 'a'.repeat(40);

  // 2. delivery_preflight_failed: body keeps 1-line header, preflight logs live once in payload
  const dpf = k.store.board.appendEvent({
    taskId: task.id,
    kind: 'handoff',
    from: { kind: 'kernel' },
    refs: [],
    createdAt: Date.now(),
    body: '@开发 的候选提交 aaaaaaa 未通过提审检查，没有发给审查人。修复后请重新提审。\n- npm run test：失败，退出码 1\nERR_PREFLIGHT_LOG',
    payload: {
      type: 'delivery_preflight_failed',
      assignmentId: aid,
      deliverySha: sha,
      authorSeatId: dev!.id,
      reason: 'failed',
      preflight: [{ command: 'npm run test', status: 'failed', exitCode: 1, output: 'ERR_PREFLIGHT_LOG' }],
    },
  });

  // 3. dispute: body keeps full dispute text once, payload omits duplicated item & reason while keeping structured fields
  const disp = k.store.gates.appendGate({
    taskId: task.id,
    from: { kind: 'seat', seatId: dev!.id },
    refs: [],
    createdAt: Date.now(),
    body: '争议上报（DISPUTE_ITEM_MARK）：DISPUTE_REASON_MARK 详细反证内容',
    payload: {
      type: 'dispute',
      item: 'DISPUTE_ITEM_MARK',
      reason: 'DISPUTE_REASON_MARK 详细反证内容',
      assignmentId: aid,
      round: 1,
      blockerIndices: [0],
    },
  });

  // 4. integration_check_result: body keeps 1-line header, passed result omits verbose output, failed keeps output
  const icr = k.store.board.appendEvent({
    taskId: task.id,
    kind: 'system',
    from: { kind: 'kernel' },
    refs: [],
    createdAt: Date.now(),
    body: '集成候选 aaaaaaaa 的检查未全部通过。\n- npm run test: FAILED_ICR_LOG',
    payload: {
      type: 'integration_check_result',
      targetHead: sha,
      candidateSha: sha,
      scripts: ['typecheck', 'test'],
      results: [
        { command: 'npm run typecheck', status: 'passed', exitCode: 0, output: 'VERBOSE_PASSED_LOG'.repeat(50) },
        { command: 'npm run test', status: 'failed', exitCode: 1, output: 'FAILED_ICR_LOG' },
      ],
    },
  });

  // 5. review_request: reads checkerHandles and outputs compact checkers
  const rrNew = k.store.board.appendEvent({
    taskId: task.id,
    kind: 'review_request',
    from: { kind: 'seat', seatId: dev!.id },
    refs: [],
    createdAt: Date.now(),
    body: '提交审查（新契约）',
    payload: {
      type: 'review_request',
      assignmentId: aid,
      title: 'T',
      round: 1,
      deliverySha: sha,
      previousDeliverySha: null,
      diffStat: '',
      checkerHandles: ['审查甲'],
    },
  });

  const res = (await k.orchestrator.handleMcpTool(leadCtx, 'board_read', {
    seqs: [dpf.seq, disp.seq, icr.seq, rrNew.seq],
  })) as { events: Array<{ seq: number; body: string; payload: Record<string, unknown> }> };

  const bySeq = new Map(res.events.map((e) => [e.seq, e]));

  const rDpf = bySeq.get(dpf.seq)!;
  assert.equal(rDpf.body.includes('ERR_PREFLIGHT_LOG'), false);
  assert.equal(JSON.stringify(rDpf.payload).includes('ERR_PREFLIGHT_LOG'), true);
  assert.equal('authorSeatId' in rDpf.payload, false);

  const rDisp = bySeq.get(disp.seq)!;
  assert.equal(rDisp.body.includes('DISPUTE_ITEM_MARK'), true);
  assert.equal(rDisp.body.includes('DISPUTE_REASON_MARK'), true);
  assert.equal('item' in rDisp.payload, false);
  assert.equal('reason' in rDisp.payload, false);
  assert.equal(rDisp.payload.type, 'dispute');
  assert.equal(rDisp.payload.assignmentId, aid);
  assert.deepEqual(rDisp.payload.blockerIndices, [0]);

  const rIcr = bySeq.get(icr.seq)!;
  assert.equal(rIcr.body.includes('FAILED_ICR_LOG'), false);
  const results = rIcr.payload.results as Array<Record<string, unknown>>;
  assert.equal(results.length, 2);
  assert.equal('output' in results[0]!, false, 'passed integration check strips verbose output');
  assert.equal(results[1]!.output, 'FAILED_ICR_LOG', 'failed integration check retains failure output');

  assert.deepEqual(bySeq.get(rrNew.seq)!.payload.checkers, ['审查甲']);
});

test('board_post harnessIssue tags the message so unattended runs can collect environment problems', async (t) => {
  const k = await memoryKernel(t);
  const { task } = await k.orchestrator.createTask({
    title: '环境问题上报',
    projectDir: null,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'full_access',
  });
  const leadCtx = { taskId: task.id, seatId: task.leadSeatId, role: 'lead' as const };
  const issue = (await k.orchestrator.handleMcpTool(leadCtx, 'board_post', {
    text: '缺少 .env.example，无法按说明启动',
    silent: true,
    harnessIssue: true,
  })) as { seq: number };
  const plain = (await k.orchestrator.handleMcpTool(leadCtx, 'board_post', { text: '普通进度', silent: true })) as { seq: number };
  assert.deepEqual(k.store.board.getEvent(task.id, issue.seq as never)?.payload, { type: 'harness_issue' });
  assert.equal(k.store.board.getEvent(task.id, plain.seq as never)?.payload ?? null, null);
});
