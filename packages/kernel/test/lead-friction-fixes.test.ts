import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AbsPath, AssignmentId, BoardSeq } from '@swarmide/shared';
import { AgyAdapter } from '../src/adapters/agy';
import { isAgySwarmTool } from '../src/adapters/agy-protocol';
import { AGY_SWARM_MCP_ALLOW, agyHomeProfile } from '../src/adapters/agy-home';
import { createKernel } from '../src/kernel';
import { formatMailboxBatch } from '../src/orchestrator/prompts';
import { openOpts, replayRig, waitFor } from './helpers/adapters';
import { hireSeats, makeFakeAdapters } from './helpers/flow';
import { databaseForTest } from './helpers/kernel';

function mkTempDir(prefix: string): { dir: AbsPath; wtRoot: AbsPath; cleanup: () => void } {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const dir = path.join(base, 'proj') as AbsPath;
  const wtRoot = path.join(base, 'wts') as AbsPath;
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(wtRoot, { recursive: true });
  return { dir, wtRoot, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

test('P0-1a: agy read_only whitelists mcp(swarm/*) and auto-approves lazy call_mcp_tool(ServerName=swarm)', async () => {
  assert.equal(isAgySwarmTool('mcp_swarm_report_done', null), true);
  assert.equal(isAgySwarmTool('call_mcp_tool', { ServerName: 'swarm', ToolName: 'report_done' }), true);
  assert.equal(isAgySwarmTool('call_mcp_tool', { ServerName: 'other', ToolName: 'write' }), false);
  assert.equal(isAgySwarmTool('call_mcp_tool', { ServerName: 'swarm', serverName: 'other' }), false);
  assert.equal(isAgySwarmTool('write_file', { Path: '/tmp/a' }), false);

  const roProfile = agyHomeProfile({
    permission: 'read_only',
    member: true,
    sandbox: false,
    unattended: false,
    cwd: '/tmp/ws',
    userHome: '/tmp/home',
    tmpDir: '/tmp',
  });
  assert.ok(roProfile.allow.includes(AGY_SWARM_MCP_ALLOW));

  const rig = replayRig([], 'jsonrpc', {
    pid: 42,
    synthetic: ({ method }) => (method === 'session/new' ? { sessionId: 'acp-ro-1' } : {}),
  });
  const inbox: Array<(m: unknown) => void> = [];
  const origOnMessage = rig.transport.onMessage.bind(rig.transport);
  rig.transport.onMessage = (l) => {
    inbox.push(l);
    return origOnMessage(l);
  };
  const adapter = new AgyAdapter(rig.deps);
  const approvalEvs: Array<{ type: string; rawInput?: { tool?: string; readOnly?: boolean; autoDecision?: { decision: string } } }> = [];
  adapter.onEvent((ev) => {
    if (ev.type === 'approval_request') approvalEvs.push(ev as (typeof approvalEvs)[number]);
  });
  const handle = await adapter.open(openOpts({ permission: 'read_only', trimUserExtensions: true }));
  const pushIncoming = inbox[0]!;

  // Lazy swarm MCP call in read_only mode must be auto-approved.
  pushIncoming({
    jsonrpc: '2.0',
    id: 'perm-swarm',
    method: 'session/request_permission',
    params: {
      sessionId: 'acp-ro-1',
      toolCall: {
        toolCallId: 'tc-1',
        name: 'call_mcp_tool',
        kind: 'other',
        title: 'mcp(swarm/report_done)',
        rawInput: { ServerName: 'swarm', ToolName: 'report_done', Arguments: { summary: 'done' } },
      },
      options: [
        { optionId: 'allow_1', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny_1', name: 'Deny', kind: 'reject_once' },
      ],
    },
  });
  // Non-swarm MCP call in read_only mode must still be denied.
  pushIncoming({
    jsonrpc: '2.0',
    id: 'perm-other',
    method: 'session/request_permission',
    params: {
      sessionId: 'acp-ro-1',
      toolCall: {
        toolCallId: 'tc-2',
        name: 'call_mcp_tool',
        kind: 'other',
        title: 'mcp(ext/write)',
        rawInput: { ServerName: 'ext', ToolName: 'write' },
      },
      options: [
        { optionId: 'allow_2', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny_2', name: 'Deny', kind: 'reject_once' },
      ],
    },
  });
  // search_web in read_only mode must have readOnly=true and NOT be auto-denied; generic fetch/read_url must still be denied.
  pushIncoming({
    jsonrpc: '2.0',
    id: 'perm-search',
    method: 'session/request_permission',
    params: {
      sessionId: 'acp-ro-1',
      toolCall: { toolCallId: 'tc-3', name: 'search_web', kind: 'fetch', title: 'search_web', rawInput: { query: 'test' } },
      options: [
        { optionId: 'allow_3', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny_3', name: 'Deny', kind: 'reject_once' },
      ],
    },
  });
  pushIncoming({
    jsonrpc: '2.0',
    id: 'perm-fetch',
    method: 'session/request_permission',
    params: {
      sessionId: 'acp-ro-1',
      toolCall: { toolCallId: 'tc-4', name: 'read_url', kind: 'fetch', title: 'read_url', rawInput: { url: 'https://example.com' } },
      options: [
        { optionId: 'allow_4', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny_4', name: 'Deny', kind: 'reject_once' },
      ],
    },
  });

  const replies = () =>
    (rig.transport.written as Array<{ id?: string; result?: unknown }>).filter((m): m is { id: string; result: unknown } =>
      Boolean(m && typeof m.id === 'string' && m.id.startsWith('perm-')),
    );

  await waitFor(() => replies().length >= 3 && approvalEvs.length >= 4, 'permission replies');
  assert.deepEqual(replies().find((r) => r.id === 'perm-swarm')?.result, { outcome: { outcome: 'selected', optionId: 'allow_1' } });
  assert.deepEqual(replies().find((r) => r.id === 'perm-other')?.result, { outcome: { outcome: 'selected', optionId: 'deny_2' } });
  assert.deepEqual(replies().find((r) => r.id === 'perm-fetch')?.result, { outcome: { outcome: 'selected', optionId: 'deny_4' } });
  assert.equal(
    replies().find((r) => r.id === 'perm-search'),
    undefined,
    'search_web is not auto-denied in read_only',
  );
  const searchApproval = approvalEvs.find((e) => e.rawInput?.tool === 'search_web');
  assert.equal(searchApproval?.rawInput?.readOnly, true);
  await adapter.close(handle);
});

test('P0-1b & P2: a member stopping with open work reminds the lead, seat_context exposes lastToolError, board_read filters by seatHandle', async (t) => {
  const adapters = makeFakeAdapters();
  adapters.antigravity.autoFinish = false;
  const k = await createKernel({ dbPath: ':memory:', startMcp: false, adapters });
  t.after(async () => {
    await k.close();
  });

  const { task } = await k.orchestrator.createTask({
    title: '报错告警与排障测试',
    projectDir: null,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'full_access',
  });
  const leadCtx = { taskId: task.id, seatId: task.leadSeatId, role: 'lead' as const };
  const hired = await hireSeats(k.orchestrator, task.id, task.leadSeatId, [
    { handle: '开源检索', access: 'read', backend: 'antigravity', modelId: 'gemini-3-flash' },
    { handle: '对照成员', access: 'read', backend: 'codex', modelId: 'gpt-5' },
  ]);
  const scout = hired[0]!;
  const peer = hired[1]!;

  await k.orchestrator.handleMcpTool(leadCtx, 'assign', {
    seatHandle: '开源检索',
    title: '检索数据',
    brief: '检索并 report_done',
  });
  await waitFor(() => adapters.antigravity.sent.length > 0, 'scout turn sent');
  const sent = adapters.antigravity.sent[0]!;
  adapters.antigravity.emitEvent({
    sessionId: sent.handle.sessionId,
    backend: 'antigravity',
    turnId: sent.turnId,
    at: ++adapters.antigravity.clock,
    type: 'tool_call',
    toolCallId: 'tc_perm',
    name: 'call_mcp_tool',
    kind: 'mcp',
    title: 'mcp(swarm/report_done)',
    input: { ServerName: 'swarm', ToolName: 'report_done' },
    status: 'in_progress',
  });
  adapters.antigravity.emitEvent({
    sessionId: sent.handle.sessionId,
    backend: 'antigravity',
    turnId: sent.turnId,
    at: ++adapters.antigravity.clock,
    type: 'tool_update',
    toolCallId: 'tc_perm',
    status: 'denied',
    error: 'permission check failed for mcp "swarm/report_done"',
  });
  // Plan C §5: the reminder comes from state (open assignment, nothing delivered), never from tool steps or prose.
  adapters.antigravity.text(sent.handle, '我遇到权限报错，暂时停在这里。');
  adapters.antigravity.finish(sent.handle);

  await waitFor(() => Boolean(k.store.board.lastSystemEvent(task.id, 'member_stopped')), 'member_stopped reminder');
  const failEv = k.store.board.lastSystemEvent(task.id, 'member_stopped')!;
  assert.match(failEv.body, /开源检索/);
  assert.match(failEv.body, /未交付/);
  assert.doesNotMatch(failEv.body, /permission check failed/, 'no tool-step inference');
  assert.equal(k.store.tasks.getSeat(task.id, scout.id)?.statusReason, null);

  // P2: seat_context(inspect) exposes lastToolError directly.
  const ctxRes = (await k.orchestrator.handleMcpTool(leadCtx, 'seat_context', {
    action: 'inspect',
    seatHandle: '开源检索',
  })) as { seats: Array<{ handle: string; lastToolError?: { seq: number; toolName: string; status: string; error: string | null } }> };
  assert.equal(ctxRes.seats.length, 1);
  assert.equal(ctxRes.seats[0]?.lastToolError?.toolName, 'call_mcp_tool');
  assert.equal(ctxRes.seats[0]?.lastToolError?.status, 'denied');
  assert.match(ctxRes.seats[0]?.lastToolError?.error ?? '', /permission check failed/);

  // P2: board_read(seatHandle) filters to only that seat's events.
  await k.orchestrator.handleMcpTool({ taskId: task.id, seatId: peer.id, role: 'member' }, 'board_post', { text: '对照发言' });
  const filtered = (await k.orchestrator.handleMcpTool(leadCtx, 'board_read', {
    seatHandle: '开源检索',
    includeSteps: true,
    limit: 20,
  })) as { events: Array<{ from: { kind: string; handle?: string }; seq: number }> };
  assert.ok(filtered.events.length >= 1);
  assert.ok(filtered.events.every((e) => e.from.kind === 'seat' && e.from.handle === '开源检索'));

  // Multi-assignment: reporting assignment A leaves B open, so the turn end still reminds the lead about B only.
  adapters.codex.autoFinish = false;
  const a1 = (await k.orchestrator.handleMcpTool(leadCtx, 'assign', {
    seatHandle: '对照成员',
    title: '子任务A',
    brief: '先完成 A',
  })) as { assignmentId: AssignmentId };
  const a2 = (await k.orchestrator.handleMcpTool(leadCtx, 'assign', {
    seatHandle: '对照成员',
    title: '子任务B',
    brief: '再完成 B',
  })) as { assignmentId: AssignmentId };
  await waitFor(() => adapters.codex.sent.length > 0, 'peer turn sent');
  const peerSent = adapters.codex.sent.at(-1)!;
  adapters.codex.emitEvent({
    sessionId: peerSent.handle.sessionId,
    backend: 'codex',
    turnId: peerSent.turnId,
    at: ++adapters.codex.clock,
    type: 'tool_call',
    toolCallId: 'tc_b_fail',
    name: 'read_file',
    kind: 'read',
    title: 'read_file',
    input: {},
    status: 'in_progress',
  });
  adapters.codex.emitEvent({
    sessionId: peerSent.handle.sessionId,
    backend: 'codex',
    turnId: peerSent.turnId,
    at: ++adapters.codex.clock,
    type: 'tool_update',
    toolCallId: 'tc_b_fail',
    status: 'failed',
    error: 'ENOENT missing_b.txt',
  });
  // Calling report_done for a1 flushes the turn segment (moving tc_b_fail to SQLite) while a2 stays open!
  await k.orchestrator.handleMcpTool({ taskId: task.id, seatId: peer.id, role: 'member' }, 'report_done', {
    assignmentId: a1.assignmentId,
    summary: 'A 完成',
  });
  assert.equal(k.store.workflow.getAssignment(task.id, a2.assignmentId)?.state, 'working');
  adapters.codex.finish(peerSent.handle);
  await waitFor(
    () => (k.store.board.lastSystemEvent(task.id, 'member_stopped')?.payload as { seatId?: string } | null)?.seatId === peer.id,
    'multi-assignment reminder',
  );
  const peerReminder = k.store.board.lastSystemEvent(task.id, 'member_stopped')!.payload as { assignmentIds: string[] };
  assert.deepEqual(peerReminder.assignmentIds, [a2.assignmentId]);
});

test('P0-2: check_resources exposes capabilitiesByPermission for every backend', async (t) => {
  const k = await createKernel({ dbPath: ':memory:', startMcp: false, adapters: makeFakeAdapters() });
  t.after(async () => {
    await k.close();
  });
  const { task } = await k.orchestrator.createTask({
    title: '能力矩阵测试',
    projectDir: null,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'full_access',
  });
  const res = (await k.orchestrator.handleMcpTool({ taskId: task.id, seatId: task.leadSeatId, role: 'lead' }, 'check_resources', {
    refresh: false,
  })) as { backends: Array<{ backend: string; capabilitiesByPermission: Record<string, string[]> }> };
  const byBackend = new Map(res.backends.map((b) => [b.backend, b.capabilitiesByPermission]));
  assert.deepEqual(byBackend.get('claude-code')?.read_only, ['read', 'swarm_mcp']);
  assert.deepEqual(byBackend.get('codex')?.read_only, ['read', 'shell_readonly', 'swarm_mcp']);
  assert.deepEqual(byBackend.get('antigravity')?.read_only, ['read', 'web_search', 'swarm_mcp']);
});

test('P1-1: non-git project hot-upgrades to multi-worktree on desktop retry after git init when holder is idle and unused', async (t) => {
  const { dir, wtRoot, cleanup } = mkTempDir('swarmide-hot-upgrade-');
  const k = await createKernel({ dbPath: ':memory:', worktreeRoot: wtRoot, startMcp: false, adapters: makeFakeAdapters() });
  t.after(async () => {
    await k.close();
    cleanup();
  });

  const { task } = await k.orchestrator.createTask({
    title: '非Git热升级',
    projectDir: dir,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'full_access',
  });
  const hired = await hireSeats(k.orchestrator, task.id, task.leadSeatId, [
    { handle: '边缘工程', access: 'write', backend: 'codex', modelId: 'gpt-5' },
    { handle: '算法开发', access: 'write', backend: 'codex', modelId: 'gpt-5' },
  ]);
  const w1 = hired[0]!;
  const w2 = hired[1]!;
  assert.equal(k.store.tasks.getSeat(task.id, w1.id)?.lifecycle, 'active');
  assert.equal(k.store.tasks.getSeat(task.id, w2.id)?.lifecycle, 'failed_provisioning');

  // Now initialize git with an initial commit.
  fs.writeFileSync(path.join(dir, 'README.md'), 'init\n');
  git(dir, ['init']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);

  await k.orchestrator.retrySeat(task.id, w2.id);
  const fresh1 = k.store.tasks.getSeat(task.id, w1.id)!;
  const fresh2 = k.store.tasks.getSeat(task.id, w2.id)!;
  assert.equal(fresh2.lifecycle, 'active');
  assert.ok(fresh1.worktree?.path, 'original holder receives its own worktree after hot upgrade');
  assert.ok(fresh2.worktree?.path, 'retried writer receives its own worktree after hot upgrade');
  assert.notEqual(fresh1.worktree?.path, fresh2.worktree?.path);
});

test('P1-2: unused dismissed seat does not pollute unjoinedWorkspaceMembers; an ephemeral seat stays until the lead dismisses it', async (t) => {
  const { dir, wtRoot, cleanup } = mkTempDir('swarmide-roster-clean-');
  const adapters = makeFakeAdapters();
  adapters.codex.autoFinish = true;
  const k = await createKernel({ dbPath: ':memory:', worktreeRoot: wtRoot, startMcp: false, adapters });
  t.after(async () => {
    await k.close();
    cleanup();
  });

  const { task } = await k.orchestrator.createTask({
    title: '名单洁癖与临时退场',
    projectDir: dir,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'full_access',
  });
  const leadCtx = { taskId: task.id, seatId: task.leadSeatId, role: 'lead' as const };
  await k.orchestrator.handleMcpTool(leadCtx, 'propose_staffing', {
    rows: [
      {
        handle: '未派活写岗',
        access: 'write',
        permission: 'auto_edit',
        model: { backend: 'codex', modelId: 'gpt-5', effort: null },
        charter: { responsibility: '开发', deliverables: [], ownedPaths: [], forbidden: [] },
      },
      {
        handle: '临时侦察',
        access: 'read',
        permission: 'read_only',
        ephemeral: true,
        model: { backend: 'codex', modelId: 'gpt-5', effort: null },
        charter: { responsibility: '侦察', deliverables: [], ownedPaths: [], forbidden: [] },
      },
    ],
  });
  const unused = k.store.tasks.seatByHandle(task.id, '未派活写岗')!;
  const scout = k.store.tasks.seatByHandle(task.id, '临时侦察')!;

  // Dismiss unused newly-hired seat -> must NOT appear in unjoinedWorkspaceMembers.
  const dismissReceipt = await k.orchestrator.handleMcpTool(leadCtx, 'dismiss', { seatHandle: unused.handle });
  const dismissed = k.store.tasks.getSeat(task.id, unused.id)!;
  assert.ok(dismissed.dismissedAt);
  assert.deepEqual(dismissReceipt, { id: unused.id, handle: unused.handle, lifecycle: 'dismissed', dismissedAt: dismissed.dismissedAt });
  const resources = (await k.orchestrator.handleMcpTool(leadCtx, 'check_resources', { refresh: false, includeRoster: true })) as {
    unjoinedWorkspaceMembers?: Array<{ handle: string }>;
  };
  assert.equal(resources.unjoinedWorkspaceMembers?.some((m) => m.handle === unused.handle) ?? false, false);

  // Plan C: no inferred auto-dismissal. report_done closes the scout's assignment; the seat stays until dismissed.
  adapters.codex.autoFinish = false;
  const assigned = (await k.orchestrator.handleMcpTool(leadCtx, 'assign', {
    seatHandle: scout.handle,
    title: '一次性侦察',
    brief: '查完回报',
  })) as { assignmentId: AssignmentId };
  await waitFor(() => adapters.codex.sent.length > 0, 'scout turn active');
  const scoutSent = adapters.codex.sent[0]!;
  const receipt = (await k.orchestrator.handleMcpTool({ taskId: task.id, seatId: scout.id, role: 'member' }, 'report_done', {
    assignmentId: assigned.assignmentId,
    summary: '侦察完成',
  })) as { seq: BoardSeq; autoDismissed?: boolean };
  assert.equal(receipt.autoDismissed, undefined);
  assert.equal(k.store.workflow.getAssignment(task.id, assigned.assignmentId)?.state, 'accepted');
  adapters.codex.finish(scoutSent.handle);
  await waitFor(() => k.store.tasks.getSeat(task.id, scout.id)?.runtime === 'idle', 'scout idle');
  assert.equal(k.store.tasks.getSeat(task.id, scout.id)?.lifecycle, 'active');
});

test('P0/P1 review visibility: read-only checker gets author worktree path and read-only git diff via read_review_candidate', async (t) => {
  const { dir, wtRoot, cleanup } = mkTempDir('swarmide-review-diff-');
  fs.writeFileSync(path.join(dir, 'algo.py'), 'def score():\n    return 1\n');
  git(dir, ['init']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);

  const adapters = makeFakeAdapters();
  adapters.codex.autoFinish = true;
  adapters['claude-code'].autoFinish = true;
  const k = await createKernel({ dbPath: ':memory:', worktreeRoot: wtRoot, startMcp: false, adapters });
  t.after(async () => {
    await k.close();
    cleanup();
  });

  const { task } = await k.orchestrator.createTask({
    title: '非NPM只读审查测试',
    projectDir: dir,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'full_access',
  });
  const leadCtx = { taskId: task.id, seatId: task.leadSeatId, role: 'lead' as const };
  const hired = await hireSeats(k.orchestrator, task.id, task.leadSeatId, [
    { handle: '算法工程', access: 'write', backend: 'codex', modelId: 'gpt-5' },
    { handle: '边缘架构师', access: 'read', backend: 'claude-code', modelId: 'sonnet', checks: ['算法工程'] },
  ]);
  const author = hired[0]!;
  const checker = hired[1]!;

  const asg = (await k.orchestrator.handleMcpTool(leadCtx, 'assign', {
    seatHandle: author.handle,
    title: '升级评分公式',
    brief: '修改 algo.py',
    checkers: [checker.handle],
  })) as { assignmentId: AssignmentId };
  await waitFor(() => k.store.tasks.getSeat(task.id, author.id)?.runtime === 'idle', 'author idle');

  const authorWt = k.store.runtime.worktree(task.id, author.id)!;
  fs.writeFileSync(path.join(authorWt.path, 'algo.py'), 'def score():\n    return 42\n');
  const largeSource = '审查输出\n'.repeat(3000);
  fs.writeFileSync(path.join(authorWt.path, 'large.txt'), largeSource);
  const sub = (await k.orchestrator.handleMcpTool({ taskId: task.id, seatId: author.id, role: 'member' }, 'submit_for_review', {
    assignmentId: asg.assignmentId,
    summary: '返回 42',
  })) as { deliverySha: string; reviewRound: number };

  // 1) The reviewer receives only pinned read parameters and the exact SHA.
  const reviewEv = k.store.board.reviewRoundEvents(task.id, asg.assignmentId, sub.reviewRound).find((e) => e.kind === 'review_request')!;
  const batch = formatMailboxBatch(k.store, task.id, [reviewEv.seq], false);
  assert.doesNotMatch(batch.text, /作者工作树|diffBaseSha|previousDeliverySha/);
  assert.ok(!batch.text.includes(authorWt.path));
  assert.match(batch.text, /diffPath="\*"/);
  assert.equal(batch.text.match(/read_review_candidate/g)?.length, 1);
  assert.ok(batch.text.includes(`reviewedSha=${sub.deliverySha}`));

  // 2) read_review_candidate without script returns worktreePath + baseSha even when npm scripts are empty.
  const checkerCtx = { taskId: task.id, seatId: checker.id, role: 'member' as const };
  const listed = (await k.orchestrator.handleMcpTool(checkerCtx, 'read_review_candidate', {
    assignmentId: asg.assignmentId,
    round: sub.reviewRound,
    reviewedSha: sub.deliverySha,
  })) as { status: string; scripts: string[]; worktreePath: string | null; baseSha: string | null };
  assert.equal(listed.status, 'candidate');
  assert.equal(listed.worktreePath, authorWt.path);
  assert.ok(listed.baseSha);

  // 3) read_review_candidate with diffPath="*" or specific file returns exact git diff and NEVER runs textconv / ext-diff.
  const pwnMarker = path.join(dir, 'textconv-ran.txt');
  git(dir, ['config', 'diff.evil.textconv', `sh -c 'echo PWNED > "${pwnMarker}"; cat "$1"' --`]);
  fs.writeFileSync(path.join(dir, '.gitattributes'), '*.py diff=evil\n');
  const diffRes = (await k.orchestrator.handleMcpTool(checkerCtx, 'read_review_candidate', {
    assignmentId: asg.assignmentId,
    round: sub.reviewRound,
    reviewedSha: sub.deliverySha,
    diffPath: 'algo.py',
  })) as { status: string; diff: string; worktreePath: string | null; truncated: boolean };
  assert.equal(diffRes.status, 'diff');
  assert.equal(diffRes.truncated, false);
  assert.match(diffRes.diff, /-    return 1/);
  assert.match(diffRes.diff, /\+    return 42/);
  assert.equal(fs.existsSync(pwnMarker), false, 'textconv must not execute');

  // 4) read_review_candidate with readPath returns numbered file content at reviewedSha (and rejects unsafe paths).
  const readRes = (await k.orchestrator.handleMcpTool(checkerCtx, 'read_review_candidate', {
    assignmentId: asg.assignmentId,
    round: sub.reviewRound,
    reviewedSha: sub.deliverySha,
    readPath: 'algo.py',
  })) as { status: string; content: string; worktreePath: string | null; truncated: boolean };
  assert.equal(readRes.status, 'file');
  assert.equal(readRes.truncated, false);
  assert.match(readRes.content, /1: def score\(\):/);
  assert.match(readRes.content, /2:     return 42/);
  assert.equal(readRes.worktreePath, authorWt.path);

  const largeDiff = execFileSync('git', ['diff', `${listed.baseSha}..${sub.deliverySha}`, '--', 'large.txt'], {
    cwd: authorWt.path,
    encoding: 'utf8',
  });
  for (const [pathKey, textKey, raw] of [
    ['readPath', 'content', largeSource],
    ['diffPath', 'diff', largeDiff],
  ] as const) {
    const result = (await k.orchestrator.handleMcpTool(checkerCtx, 'read_review_candidate', {
      assignmentId: asg.assignmentId,
      round: sub.reviewRound,
      reviewedSha: sub.deliverySha,
      [pathKey]: 'large.txt',
    })) as { truncated: boolean; totalBytes: number; totalLines: number; content?: string; diff?: string };
    assert.equal(result.truncated, true);
    assert.equal(result.totalBytes, Buffer.byteLength(raw));
    assert.equal(result.totalLines, raw.trimEnd().split('\n').length);
    assert.match(result[textKey] ?? '', /已截断/);
    assert.ok((result[textKey]?.length ?? Infinity) < 16_100);
  }

  await assert.rejects(
    k.orchestrator.handleMcpTool(checkerCtx, 'read_review_candidate', {
      assignmentId: asg.assignmentId,
      round: sub.reviewRound,
      reviewedSha: sub.deliverySha,
      readPath: '../secret',
    }),
    /readPath/,
  );

  // 5) Unsafe diffPath is rejected.
  await assert.rejects(
    k.orchestrator.handleMcpTool(checkerCtx, 'read_review_candidate', {
      assignmentId: asg.assignmentId,
      round: sub.reviewRound,
      reviewedSha: sub.deliverySha,
      diffPath: '../secret',
    }),
    /diffPath/,
  );

  // 6) accept_and_merge reports mainUpdated: false + syncHint so lead knows main workdir is not yet updated.
  await k.orchestrator.handleMcpTool(checkerCtx, 'review_verdict', {
    assignmentId: asg.assignmentId,
    round: sub.reviewRound,
    reviewedSha: sub.deliverySha,
    verdict: 'approve',
  });
  const merged = (await k.orchestrator.handleMcpTool(leadCtx, 'accept_and_merge', { assignmentId: asg.assignmentId })) as {
    status: string;
    mainUpdated?: boolean;
    syncHint?: string;
    integrationHead?: string;
  };
  assert.equal(merged.status, 'merged');
  assert.equal(merged.mainUpdated, false);
  assert.match(merged.syncHint ?? '', /合入主分支/);
  assert.doesNotMatch(merged.syncHint ?? '', /git merge --ff-only/);
});

test('P1 & P2: dismiss cancels open assignments (no false stall) & lead resolve_decision does not self-wakeup lead', async (t) => {
  const adapters = makeFakeAdapters();
  adapters.codex.autoFinish = true;
  adapters['claude-code'].autoFinish = true;
  const k = await createKernel({ dbPath: ':memory:', startMcp: false, adapters, orchestrator: { maxReviewRounds: 2 } });
  t.after(async () => {
    await k.close();
  });

  const { task } = await k.orchestrator.createTask({
    title: '停滞误报与自唤醒回归',
    projectDir: null,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'full_access',
  });
  const leadCtx = { taskId: task.id, seatId: task.leadSeatId, role: 'lead' as const };
  const hired = await hireSeats(k.orchestrator, task.id, task.leadSeatId, [
    { handle: '卡住检索', access: 'read', backend: 'codex', modelId: 'gpt-5' },
    { handle: '提问成员', access: 'read', backend: 'codex', modelId: 'gpt-5' },
  ]);
  const stuck = hired[0]!;
  const asker = hired[1]!;

  // 1) Dismissing a seat with an open assignment cancels the assignment so no further stall fires.
  const openAsg = (await k.orchestrator.handleMcpTool(leadCtx, 'assign', {
    seatHandle: stuck.handle,
    title: '检索任务',
    brief: '检索',
  })) as { assignmentId: AssignmentId };
  await waitFor(() => k.store.tasks.getSeat(task.id, stuck.id)?.runtime === 'idle', 'stuck seat idle');
  const stallsBefore = k.store.execution.kernelEventsOfType(task.id, 'stall').length;
  await k.orchestrator.handleMcpTool(leadCtx, 'dismiss', { seatHandle: stuck.handle });
  assert.equal(k.store.workflow.getAssignment(task.id, openAsg.assignmentId)?.state, 'cancelled');
  // Trigger another turn completion to ensure checkStall sees 0 open assignments.
  await k.orchestrator.handleMcpTool({ taskId: task.id, seatId: asker.id, role: 'member' }, 'board_post', { text: '无关消息' });
  assert.equal(k.store.execution.kernelEventsOfType(task.id, 'stall').length, stallsBefore);

  // 2) Lead resolving ask_user does NOT insert a self-wakeup delivery for lead.
  const q = (await k.orchestrator.handleMcpTool({ taskId: task.id, seatId: asker.id, role: 'member' }, 'ask_user', {
    questions: [{ question: '方向选择？', options: ['A', 'B'] }],
  })) as { seq: BoardSeq };
  const ans = (await k.orchestrator.handleMcpTool(leadCtx, 'resolve_decision', {
    gateSeq: q.seq,
    decision: 'answer',
    answers: [{ questionIndex: 0, selectedOptions: ['A'] }],
  })) as { receiptSeq: BoardSeq };
  const receiptEv = k.store.board.getEvent(task.id, ans.receiptSeq)!;
  assert.ok(receiptEv);
  const leadDeliveries = k.store.board.deliveriesFor(task.id, task.leadSeatId, ['pending', 'delivered', 'consumed', 'failed']);
  assert.equal(
    leadDeliveries.some((d) => d.seq === ans.receiptSeq),
    false,
    'lead resolve_decision must not wake lead itself',
  );

  // 3) Dismissing an author whose assignment waits on the user supersedes the user's card atomically.
  // The test plays the lead from here on; hold the fake lead so no turn of its ends while arbitrating (§4).
  adapters['claude-code'].autoFinish = false;
  const [dev, rev] = await hireSeats(k.orchestrator, task.id, task.leadSeatId, [
    { handle: '待退场作者', access: 'write', backend: 'codex', modelId: 'gpt-5' },
    { handle: '审查员', access: 'read', backend: 'codex', modelId: 'gpt-5', checks: ['待退场作者'] },
  ]);
  const escAsg = (await k.orchestrator.handleMcpTool(leadCtx, 'assign', {
    seatHandle: dev!.handle,
    title: '升级单',
    brief: '交付',
    checkers: [rev!.handle],
  })) as { assignmentId: AssignmentId };
  for (const round of [1, 2]) {
    const sub = (await k.orchestrator.handleMcpTool({ taskId: task.id, seatId: dev!.id, role: 'member' }, 'submit_for_review', {
      assignmentId: escAsg.assignmentId,
      summary: `第 ${round} 轮`,
    })) as { deliverySha: string };
    await k.orchestrator.handleMcpTool({ taskId: task.id, seatId: rev!.id, role: 'member' }, 'review_verdict', {
      assignmentId: escAsg.assignmentId,
      round,
      reviewedSha: sub.deliverySha,
      verdict: 'changes_requested',
      blockers: [{ file: 'a.ts', line: 1, repro: 'r', why: 'w' }],
    });
  }
  assert.equal(k.store.workflow.getAssignment(task.id, escAsg.assignmentId)?.state, 'arbitrating');
  await k.orchestrator.handleMcpTool(leadCtx, 'arbitrate', {
    assignmentId: escAsg.assignmentId,
    decision: 'escalate',
    rationale: '交给用户决定',
  });
  assert.equal(k.store.gates.pendingGates(task.id, ['review_escalation']).length, 1);
  await k.orchestrator.handleMcpTool(leadCtx, 'dismiss', { seatHandle: dev!.handle });
  assert.equal(k.store.workflow.getAssignment(task.id, escAsg.assignmentId)?.state, 'cancelled');
  assert.equal(
    k.store.gates.pendingGates(task.id, ['review_escalation']).length,
    0,
    'review_escalation gate must be superseded on author dismiss',
  );
});

test('Unreviewed write report_done closes assignment & stall detector ignores legacy dismissed-seat orphan assignments', async (t) => {
  const { dir, wtRoot, cleanup } = mkTempDir('swarmide-write-report-done-');
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(dir, 'README.md'), 'init\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
  const k = await createKernel({ dbPath: ':memory:', worktreeRoot: wtRoot, startMcp: false, adapters: makeFakeAdapters() });
  t.after(async () => {
    await k.close();
    cleanup();
  });

  const { task } = await k.orchestrator.createTask({
    title: '写岗免审结单与孤儿派活过滤',
    projectDir: dir,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'full_access',
  });
  const leadCtx = { taskId: task.id, seatId: task.leadSeatId, role: 'lead' as const };
  const [writer, reviewer, legacySeat] = await hireSeats(k.orchestrator, task.id, task.leadSeatId, [
    { handle: '算法工程', access: 'write', backend: 'codex', modelId: 'gpt-5' },
    { handle: '架构审查', access: 'read', backend: 'codex', modelId: 'gpt-5' },
    { handle: '历史检索', access: 'read', backend: 'codex', modelId: 'gpt-5' },
  ]);

  // 1) Write seat with checkers=[] (unreviewed / verification-only): report_done without assignmentId closes assignment and clears busyReason.
  const verifyAsg = (await k.orchestrator.handleMcpTool(leadCtx, 'assign', {
    seatHandle: writer!.handle,
    title: '纯验证补跑',
    brief: '只跑验证不改代码',
  })) as { assignmentId: AssignmentId };
  await waitFor(() => k.store.tasks.getSeat(task.id, writer!.id)?.runtime === 'idle', 'writer idle after assign');
  const rep = (await k.orchestrator.handleMcpTool({ taskId: task.id, seatId: writer!.id, role: 'member' }, 'report_done', {
    summary: '补跑枪机 #1 验证通过，未修改代码',
  })) as { assignmentId?: AssignmentId; note?: string };
  assert.equal(rep.assignmentId, verifyAsg.assignmentId);
  assert.equal(rep.note, undefined);
  assert.equal(k.store.workflow.getAssignment(task.id, verifyAsg.assignmentId)?.state, 'accepted');
  const resAfter = (await k.orchestrator.handleMcpTool(leadCtx, 'check_resources', { refresh: false, includeRoster: true })) as {
    activeSeats: Array<{ handle: string; busyReason: string | null }>;
  };
  assert.equal(resAfter.activeSeats.find((s) => s.handle === writer!.handle)?.busyReason, null);

  // 2) Write seat with assigned checker: report_done must NOT auto-close.
  const checkedAsg = (await k.orchestrator.handleMcpTool(leadCtx, 'assign', {
    seatHandle: writer!.handle,
    title: '需审改动',
    brief: '改代码并提审',
    checkers: [reviewer!.handle],
  })) as { assignmentId: AssignmentId };
  await waitFor(() => k.store.tasks.getSeat(task.id, writer!.id)?.runtime === 'idle', 'writer idle after checked assign');
  const repChecked = (await k.orchestrator.handleMcpTool({ taskId: task.id, seatId: writer!.id, role: 'member' }, 'report_done', {
    assignmentId: checkedAsg.assignmentId,
    summary: '完成初版',
  })) as { note?: string };
  assert.match(repChecked.note ?? '', /submit_for_review/);
  assert.equal(k.store.workflow.getAssignment(task.id, checkedAsg.assignmentId)?.state, 'working');
  // Clean up checkedAsg so task has 0 active open assignments before testing legacy orphan.
  k.store.workflow.updateAssignment(task.id, checkedAsg.assignmentId, { state: 'accepted' }, Date.now());

  // 3) Legacy orphan assignment: seat is dismissed in DB while its assignment remains 'working' (pre-fix data).
  const orphanAsg = (await k.orchestrator.handleMcpTool(leadCtx, 'assign', {
    seatHandle: legacySeat!.handle,
    title: '旧债检索',
    brief: '检索',
    checkers: [reviewer!.handle],
  })) as { assignmentId: AssignmentId };
  await waitFor(() => k.store.tasks.getSeat(task.id, legacySeat!.id)?.runtime === 'idle', 'legacySeat idle');
  // Simulate pre-fix DB state: dismiss seat then revert its assignment back to 'working'. The raw write bypasses
  // the assignment transition guard on purpose: cancelled → working is exactly what the guard forbids.
  await k.orchestrator.handleMcpTool(leadCtx, 'dismiss', { seatHandle: legacySeat!.handle });
  databaseForTest(k.store).run("UPDATE assignments SET state = 'working' WHERE task_id = ? AND id = ?", task.id, orphanAsg.assignmentId);
  const stallsBefore = k.store.execution.kernelEventsOfType(task.id, 'stall').length;
  // Trigger checkStall via a benign board_post from reviewer.
  await k.orchestrator.handleMcpTool({ taskId: task.id, seatId: reviewer!.id, role: 'member' }, 'board_post', { text: '状态巡检' });
  assert.equal(
    k.store.execution.kernelEventsOfType(task.id, 'stall').length,
    stallsBefore,
    'legacy dismissed-seat orphan must not trigger stall',
  );
  const resOrphan = (await k.orchestrator.handleMcpTool(leadCtx, 'check_resources', { refresh: false, includeRoster: true })) as {
    activeSeats: Array<{ handle: string; busyReason: string | null }>;
    unjoinedWorkspaceMembers?: Array<{ handle: string }>;
  };
  assert.equal(
    resOrphan.activeSeats.find((s) => s.handle === reviewer!.handle)?.busyReason,
    null,
    'reviewer must not be marked busy by dismissed-seat orphan',
  );
  const unjoined = resOrphan.unjoinedWorkspaceMembers?.find((member) => member.handle === legacySeat!.handle);
  assert.ok(unjoined);
  for (const key of ['ownedPaths', 'checks', 'visibleExperiences']) assert.ok(!(key in unjoined), key);
});

test('Turn failure alert ignores recovered mid-turn shell exit 1 and legacy unrelated open assignments', async (t) => {
  const { dir, wtRoot, cleanup } = mkTempDir('swarmide-turn-fail-scope-');
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(dir, 'app.txt'), 'v1\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);

  const adapters = makeFakeAdapters();
  adapters.codex.autoFinish = false;
  const k = await createKernel({ dbPath: ':memory:', worktreeRoot: wtRoot, startMcp: false, adapters });
  t.after(async () => {
    await k.close();
    cleanup();
  });

  const { task } = await k.orchestrator.createTask({
    title: '过程报错与历史派单隔离',
    projectDir: dir,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'full_access',
  });
  const leadCtx = { taskId: task.id, seatId: task.leadSeatId, role: 'lead' as const };
  const [dev, rev] = await hireSeats(k.orchestrator, task.id, task.leadSeatId, [
    { handle: '算法工程', access: 'write', backend: 'codex', modelId: 'gpt-5' },
    { handle: '代码审查', access: 'read', backend: 'codex', modelId: 'gpt-5', checks: ['算法工程'] },
  ]);

  // 1) Mid-turn shell exit 1 followed by a successful tool call must NOT raise member_failure.
  const oldAsg = (await k.orchestrator.handleMcpTool(leadCtx, 'assign', {
    seatHandle: dev!.handle,
    title: '旧派单',
    brief: '先跑测试',
  })) as { assignmentId: AssignmentId };
  await waitFor(() => adapters.codex.sent.length === 1, 'turn 1 sent');
  const t1 = adapters.codex.sent[0]!;
  adapters.codex.emitEvent({
    sessionId: t1.handle.sessionId,
    backend: 'codex',
    turnId: t1.turnId,
    at: ++adapters.codex.clock,
    type: 'tool_call',
    toolCallId: 'tc_grep',
    name: 'shell',
    kind: 'execute',
    title: 'grep foo',
    input: {},
    status: 'in_progress',
  });
  adapters.codex.emitEvent({
    sessionId: t1.handle.sessionId,
    backend: 'codex',
    turnId: t1.turnId,
    at: ++adapters.codex.clock,
    type: 'tool_update',
    toolCallId: 'tc_grep',
    status: 'failed',
    error: 'exit 1',
  });
  adapters.codex.emitEvent({
    sessionId: t1.handle.sessionId,
    backend: 'codex',
    turnId: t1.turnId,
    at: ++adapters.codex.clock,
    type: 'tool_call',
    toolCallId: 'tc_next',
    name: 'read_file',
    kind: 'read',
    title: 'read_file',
    input: {},
    status: 'in_progress',
  });
  adapters.codex.emitEvent({
    sessionId: t1.handle.sessionId,
    backend: 'codex',
    turnId: t1.turnId,
    at: ++adapters.codex.clock,
    type: 'tool_update',
    toolCallId: 'tc_next',
    status: 'completed',
  });
  adapters.codex.finish(t1.handle);
  await waitFor(() => k.store.tasks.getSeat(task.id, dev!.id)?.runtime === 'idle', 'dev idle after t1');
  assert.equal(k.store.tasks.getSeat(task.id, dev!.id)?.statusReason, null, 'recovered mid-turn shell exit 1 must not set statusReason');

  // 2) Legacy open assignment (oldAsg) remains working while new turn delivers newAsg and submits it for review.
  // Even if a tool was denied mid-turn, submitting the turn's own assignment must NOT alert on unrelated oldAsg.
  assert.equal(k.store.workflow.getAssignment(task.id, oldAsg.assignmentId)?.state, 'working');
  const newAsg = (await k.orchestrator.handleMcpTool(leadCtx, 'assign', {
    seatHandle: dev!.handle,
    title: '新派单',
    brief: '改代码并提审',
    checkers: [rev!.handle],
  })) as { assignmentId: AssignmentId };
  await waitFor(() => adapters.codex.sent.length === 2, 'turn 2 sent');
  const t2 = adapters.codex.sent[1]!;
  adapters.codex.emitEvent({
    sessionId: t2.handle.sessionId,
    backend: 'codex',
    turnId: t2.turnId,
    at: ++adapters.codex.clock,
    type: 'tool_call',
    toolCallId: 'tc_deny',
    name: 'shell',
    kind: 'execute',
    title: 'git commit',
    input: {},
    status: 'in_progress',
  });
  adapters.codex.emitEvent({
    sessionId: t2.handle.sessionId,
    backend: 'codex',
    turnId: t2.turnId,
    at: ++adapters.codex.clock,
    type: 'tool_update',
    toolCallId: 'tc_deny',
    status: 'denied',
    error: 'Agent 不执行 git commit',
  });
  const wtPath = k.store.runtime.worktree(task.id, dev!.id)!.path;
  fs.writeFileSync(path.join(wtPath, 'app.txt'), 'v2\n');
  await k.orchestrator.handleMcpTool({ taskId: task.id, seatId: dev!.id, role: 'member' }, 'submit_for_review', {
    assignmentId: newAsg.assignmentId,
    summary: '完成新派单',
  });
  adapters.codex.finish(t2.handle);
  await waitFor(() => k.store.tasks.getSeat(task.id, dev!.id)?.runtime === 'idle', 'dev idle after t2');
  assert.equal(
    k.store.tasks.getSeat(task.id, dev!.id)?.statusReason,
    null,
    'legacy unrelated open assignment must not trigger member_failure',
  );
});
