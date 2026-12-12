import type { StoredTurnMessage as AgentMessagePayload } from '../src/util/turn-message';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AbsPath, AssignmentId, BoardRecord, BoardSeq, Seat, Task } from '@swarmide/shared';
import { createKernel } from '../src/kernel';
import { toolsForSeat, type SeatToolProfile } from '../src/mcp/tools';
import { buildSystemPrompt, formatMailboxBatch, STAFFING_GUIDE } from '../src/orchestrator/prompts';
import { gitOrThrow } from '../src/worktree/git';
import { waitFor } from './helpers/adapters';
import { hireSeats, makeFakeAdapters } from './helpers/flow';
import { dig } from './helpers/json';
import { memoryKernel } from './helpers/kernel';

// Shrink-only ratchet for resident prompt + tool schema size (buildSystemPrompt + JSON.stringify(tools)).
// The numbers below are the last measured sizes (2026-12-10); the ceiling is measured + BUDGET_HEADROOM.
// After a change that shrinks a role's footprint, lower its numbers to the new live values (set one
// to 0 temporarily and the failure message prints the live size) to keep the ratchet tight.
// Never raise them to make room for new prompt/tool text — trim something else instead.
const BUDGET_HEADROOM = 0.03;
const RESIDENT_BUDGET = {
  lead: { chars: 15702, bytes: 16724 },
  write: { chars: 5431, bytes: 5895 },
  read: { chars: 6404, bytes: 6880 },
} as const;
const DESCRIPTION_BUDGET = { ask_user: 170, review_verdict: 342 } as const;
const ceilingOf = (measured: number) => Math.floor(measured * (1 + BUDGET_HEADROOM));

const sampleTask: Task = {
  id: 'tsk_budget' as Task['id'],
  title: '测试',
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

const sampleSeat: Seat = {
  id: sampleTask.leadSeatId,
  taskId: sampleTask.id,
  handle: '岗位',
  role: 'lead',
  roleCategory: 'lead',
  access: 'write',
  charter: { responsibility: '', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
  model: { backend: 'claude-code', modelId: 'sonnet', effort: null },
  permission: 'auto_edit',
  lifecycle: 'active',
  runtime: 'idle',
  checks: [],
  currentSessionId: null,
  worktree: null,
  lastReadSeq: null,
  statusReason: null,
  createdAt: sampleTask.createdAt,
  dismissedAt: null,
};

test('resident budget ratchet: lead, write-member, and read-member prompt + tool schema totals stay within measured + headroom', () => {
  const cases: Array<{
    key: keyof typeof RESIDENT_BUDGET;
    seat: Seat;
    profile: SeatToolProfile;
  }> = [
    { key: 'lead', seat: { ...sampleSeat, role: 'lead', access: 'write' }, profile: { role: 'lead' } },
    {
      key: 'write',
      seat: { ...sampleSeat, id: 'seat_w' as Seat['id'], role: 'member', access: 'write' },
      profile: { role: 'member', access: 'write', canReview: false },
    },
    {
      key: 'read',
      seat: { ...sampleSeat, id: 'seat_r' as Seat['id'], role: 'member', access: 'read' },
      profile: { role: 'member', access: 'read', canReview: true },
    },
  ];

  for (const c of cases) {
    const prompt = buildSystemPrompt(sampleTask, c.seat, null);
    const toolsJson = JSON.stringify(toolsForSeat(c.profile));
    const totalChars = prompt.length + toolsJson.length;
    const totalBytes = Buffer.byteLength(prompt) + Buffer.byteLength(toolsJson);
    const base = RESIDENT_BUDGET[c.key];
    const maxChars = ceilingOf(base.chars);
    const maxBytes = ceilingOf(base.bytes);
    assert.ok(totalChars <= maxChars, `${c.key}: chars ${totalChars} exceeds ratchet ceiling ${maxChars} (measured ${base.chars})`);
    assert.ok(totalBytes <= maxBytes, `${c.key}: bytes ${totalBytes} exceeds ratchet ceiling ${maxBytes} (measured ${base.bytes})`);
    // Dispute appeal rule must take 0 bytes in resident system prompts
    assert.doesNotMatch(prompt, /dispute|申诉/);
  }

  const allLeadTools = toolsForSeat({ role: 'lead' });
  const askUser = allLeadTools.find((t) => t.name === 'ask_user')!;
  assert.ok(
    askUser.description.length <= ceilingOf(DESCRIPTION_BUDGET.ask_user),
    `ask_user description too long: ${askUser.description.length} (measured ${DESCRIPTION_BUDGET.ask_user})`,
  );
  const reviewVerdict = allLeadTools.find((t) => t.name === 'review_verdict')!;
  assert.ok(
    reviewVerdict.description.length <= ceilingOf(DESCRIPTION_BUDGET.review_verdict),
    `review_verdict description too long: ${reviewVerdict.description.length} (measured ${DESCRIPTION_BUDGET.review_verdict})`,
  );
  const lineDescription = dig(reviewVerdict.inputSchema, 'properties', 'blockers', 'items', 'properties', 'line', 'description');
  assert.match(String(lineDescription ?? ''), /Positive source line/);
});

test('lead prompt keeps core rules resident and discloses staffing/model details at the point of use', () => {
  const lead = buildSystemPrompt(sampleTask, { ...sampleSeat, role: 'lead' }, null);
  for (const s of [
    '单个简单任务主控直接完成，不派成员',
    'staffingGuide',
    '按风险、够用即可',
    'assign.brief 就是它拿到的全部信息',
    '只适合简单实现',
    '必须指定他人',
  ]) {
    assert.ok(lead.includes(s), `missing: ${s}`);
  }
  // Details that arrive with the matching tool or event must not be duplicated in the resident prompt.
  for (const s of ['相对成本档', 'switch_model（', 'ephemeral', '50%', 'arbitrate', 'respond_command', '按岗择优']) {
    assert.ok(!lead.includes(s), `resident prompt should not carry: ${s}`);
  }
  for (const s of ['相对成本档', '仅为默认建议', '中低难度及一次性侦察用低成本模型', '中高难度再用中高成本模型', '高风险才点名高档']) {
    assert.ok(STAFFING_GUIDE.includes(s), `staffing guide missing: ${s}`);
  }
  const leadTools = toolsForSeat({ role: 'lead' });
  const desc = (name: string) => leadTools.find((tool) => tool.name === name)!.description;
  assert.match(desc('switch_model'), /assign takes no model.*Pass effort explicitly.*antigravity/);
  assert.match(desc('propose_staffing'), /staffingGuide.*omit effort.*ephemeral=true.*not a same-name hire/);
  assert.match(desc('seat_context'), /assign takes context/);
  assert.match(desc('check_resources'), /staffingGuide/);
  assert.match(desc('set_task_contract'), /script names such as "test".*not "npm test"/);
  assert.match(lead, /独立审查人写进作者的 assign\.checkers，提审后内核自动通知/);
  assert.match(lead, /咨询\/侦察不传 checkers/);
  const assign = leadTools.find((tool) => tool.name === 'assign')!;
  const fields = assign.inputSchema.properties as Record<string, { description?: string }>;
  assert.match(fields.checkers?.description ?? '', /on this author assignment.*notifies them automatically/);
});

test('read-only prompt gives review and consultation distinct completion rules', () => {
  const prompt = buildSystemPrompt(sampleTask, { ...sampleSeat, role: 'member', access: 'read' }, null);
  assert.match(prompt, /审查用 review_verdict 区分阻断与建议，提交即结案，勿再调 report_done/);
  assert.match(prompt, /仅咨询\/侦察调 report_done（有单号则传 assignmentId）/);
});

test('P0.5 tool schema trimming: read-only, non-checker write, and checker write seats get tailored MCP tool lists', async (t) => {
  const k = await createKernel({ dbPath: ':memory:', startMcp: true, adapters: makeFakeAdapters() });
  t.after(async () => {
    await k.close();
  });

  const { task } = await k.orchestrator.createTask({
    title: '工具裁剪测试',
    projectDir: null,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'full_access',
  });
  const [writer, writerChecker, reader] = await hireSeats(k.orchestrator, task.id, task.leadSeatId, [
    { handle: '纯写开发', access: 'write', backend: 'codex', modelId: 'm' },
    { handle: '兼审开发', access: 'write', backend: 'codex', modelId: 'm', checks: ['纯写开发'] },
    { handle: '只读审查', access: 'read', backend: 'antigravity', modelId: 'm', checks: ['纯写开发'] },
  ]);

  const listToolsFor = async (seatId: Seat['id'], role: 'lead' | 'member') => {
    const grant = k.mcpServer!.issueToken(task.id, seatId, role);
    const resp = await k.mcpServer!.handleRequest({ id: 1, seatId: grant.seatId, token: grant.token, op: 'list_tools' });
    assert.equal(resp.ok, true);
    return (resp.result as { tools: Array<{ name: string }> }).tools.map((x) => x.name);
  };

  // Read-only seat: no write delivery tools, keeps review tools
  const readTools = await listToolsFor(reader!.id, 'member');
  assert.equal(readTools.includes('prepare_delivery_check'), false);
  assert.equal(readTools.includes('submit_for_review'), false);
  assert.equal(readTools.includes('review_verdict'), true);
  assert.equal(readTools.includes('read_review_candidate'), true);

  // Pure write seat (checks=[], no open review assignment): no review tools, keeps delivery tools
  const writeToolsBefore = await listToolsFor(writer!.id, 'member');
  assert.equal(writeToolsBefore.includes('prepare_delivery_check'), false);
  assert.equal(writeToolsBefore.includes('submit_for_review'), true);
  assert.equal(writeToolsBefore.includes('review_verdict'), false);
  assert.equal(writeToolsBefore.includes('read_review_candidate'), false);

  // Write seat configured with checks: keeps both delivery and review tools
  const checkerWriteTools = await listToolsFor(writerChecker!.id, 'member');
  assert.equal(checkerWriteTools.includes('prepare_delivery_check'), false);
  assert.equal(checkerWriteTools.includes('review_verdict'), true);
  assert.equal(checkerWriteTools.includes('read_review_candidate'), true);

  // Pure write seat explicitly assigned as checker on an active assignment dynamically gains review tools
  await k.orchestrator.handleMcpTool({ taskId: task.id, seatId: task.leadSeatId, role: 'lead' }, 'assign', {
    title: '测试派活',
    seatHandle: '兼审开发',
    brief: '由纯写开发交叉审查',
    checkers: ['纯写开发'],
  });
  const writeToolsWhenChecker = await listToolsFor(writer!.id, 'member');
  assert.equal(writeToolsWhenChecker.includes('review_verdict'), true);
  assert.equal(writeToolsWhenChecker.includes('read_review_candidate'), true);

  // Read-only seat assigned a checked deliverable dynamically exposes submit_for_review (still without prepare_delivery_check)
  await k.orchestrator.handleMcpTool({ taskId: task.id, seatId: task.leadSeatId, role: 'lead' }, 'assign', {
    title: '测试派活',
    seatHandle: '只读审查',
    brief: '需独立复核的调研报告',
    checkers: ['兼审开发'],
  });
  const checkedReadTools = await listToolsFor(reader!.id, 'member');
  assert.equal(checkedReadTools.includes('submit_for_review'), true);
  assert.equal(checkedReadTools.includes('prepare_delivery_check'), false);
});

test('P0.5 R2: real scheduler refreshes cached MCP client sessions before delivering review_request or checked read-only assign', async (t) => {
  const adapters = makeFakeAdapters();
  adapters.antigravity.autoFinish = false;
  adapters['claude-code'].autoFinish = false;
  const k = await createKernel({ dbPath: ':memory:', startMcp: true, adapters });
  t.after(async () => {
    await k.close();
  });

  // Simulate real MCP clients that fetch & cache tools/list once upon adapter.open()
  const cachedToolsBySession = new Map<string, string[]>();
  const wrapAdapter = (adapter: typeof adapters.antigravity) => {
    const origOpen = adapter.open.bind(adapter);
    adapter.open = async (opts) => {
      const handle = await origOpen(opts);
      const args = opts.mcpServers[0]?.args ?? [];
      const seatIdx = args.indexOf('--seat'),
        tokenIdx = args.indexOf('--token-file');
      if (seatIdx >= 0 && tokenIdx >= 0) {
        const token = fs.readFileSync(args[tokenIdx + 1]!, 'utf8');
        const resp = await k.mcpServer!.handleRequest({ id: 1, seatId: args[seatIdx + 1]!, token, op: 'list_tools' });
        assert.equal(resp.ok, true);
        cachedToolsBySession.set(
          handle.sessionId,
          (resp.result as { tools: Array<{ name: string }> }).tools.map((x) => x.name),
        );
      }
      return handle;
    };
  };
  wrapAdapter(adapters.antigravity);
  wrapAdapter(adapters['claude-code']);

  const { task } = await k.orchestrator.createTask({
    title: '真实调度工具表刷新测试',
    projectDir: null,
    lead: { backend: 'codex', modelId: 'm', effort: null },
    permission: 'full_access',
  });
  const leadCtx = { taskId: task.id, seatId: task.leadSeatId, role: 'lead' as const };
  const [writerA] = await hireSeats(k.orchestrator, task.id, task.leadSeatId, [
    { handle: '作者甲', access: 'write', backend: 'codex', modelId: 'm' },
    { handle: '临时审写', access: 'write', backend: 'antigravity', modelId: 'm' },
    { handle: '调研只读', access: 'read', backend: 'claude-code', modelId: 'm' },
  ]);

  // Start real scheduled turns so both writerB and reader open sessions and cache initial trimmed tools/list
  await k.orchestrator.handleMcpTool(leadCtx, 'board_post', { to: ['临时审写'], text: '先做热身' });
  await k.orchestrator.handleMcpTool(leadCtx, 'board_post', { to: ['调研只读'], text: '先做热身' });
  await waitFor(() => adapters.antigravity.sent.length === 1 && adapters['claude-code'].sent.length === 1, 'initial turns delivered');
  const firstWriterSession = adapters.antigravity.sent[0]!.handle;
  const firstReaderSession = adapters['claude-code'].sent[0]!.handle;
  assert.equal(cachedToolsBySession.get(firstWriterSession.sessionId)?.includes('review_verdict'), false);
  assert.equal(cachedToolsBySession.get(firstReaderSession.sessionId)?.includes('submit_for_review'), false);

  // While writerB's old turn is still active, assign writerA with temporary checker writerB and submit_for_review
  const { assignmentId } = (await k.orchestrator.handleMcpTool(leadCtx, 'assign', {
    title: '测试派活',
    seatHandle: '作者甲',
    brief: '交付给临时写审查人',
    checkers: ['临时审写'],
  })) as { assignmentId: AssignmentId };
  await k.orchestrator.handleMcpTool({ taskId: task.id, seatId: writerA!.id, role: 'member' }, 'submit_for_review', {
    assignmentId,
    summary: '完成实现',
  });
  // Must NOT steer review_request into stale active turn; after old turn finishes, scheduler reopens with review tools!
  assert.equal(adapters.antigravity.steered.length, 0);
  adapters.antigravity.finish(firstWriterSession);
  await waitFor(() => adapters.antigravity.sent.length === 2, 'review_request delivered on refreshed session');
  const refreshedWriterSession = adapters.antigravity.sent[1]!.handle;
  assert.notEqual(refreshedWriterSession.sessionId, firstWriterSession.sessionId);
  assert.equal(cachedToolsBySession.get(refreshedWriterSession.sessionId)?.includes('review_verdict'), true);
  assert.equal(cachedToolsBySession.get(refreshedWriterSession.sessionId)?.includes('read_review_candidate'), true);
  adapters.antigravity.finish(refreshedWriterSession);

  // Assign a checked deliverable to reader while its old turn is active -> delivered on refreshed session with submit_for_review!
  await k.orchestrator.handleMcpTool(leadCtx, 'assign', {
    title: '测试派活',
    seatHandle: '调研只读',
    brief: '带审查的只读调研',
    checkers: ['作者甲'],
  });
  assert.equal(adapters['claude-code'].steered.length, 0);
  adapters['claude-code'].finish(firstReaderSession);
  await waitFor(() => adapters['claude-code'].sent.length === 2, 'checked assign delivered on refreshed read-only session');
  const refreshedReaderSession = adapters['claude-code'].sent[1]!.handle;
  assert.notEqual(refreshedReaderSession.sessionId, firstReaderSession.sessionId);
  assert.equal(cachedToolsBySession.get(refreshedReaderSession.sessionId)?.includes('submit_for_review'), true);
  assert.equal(cachedToolsBySession.get(refreshedReaderSession.sessionId)?.includes('prepare_delivery_check'), false);
  adapters['claude-code'].finish(refreshedReaderSession);
});

test('P0.5 compact MCP receipts, check_resources trimming, and board_read dedup + noise filtering', async (t) => {
  const k = await memoryKernel(t);
  const { task } = await k.orchestrator.createTask({
    title: '回包瘦身测试',
    projectDir: null,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'full_access',
  });
  const leadCtx = { taskId: task.id, seatId: task.leadSeatId, role: 'lead' as const };

  // Seed quota snapshot with verbose provenance/windowMinutes/fetchedAt
  k.store.runtime.insertQuota({
    backend: 'codex',
    group: '账号 1',
    plan: 'Plus',
    provenance: 'reported',
    fetchedAt: 1700000000000,
    windows: [{ name: '5h', windowMinutes: 300, usedFraction: 0.25, resetsAt: 1700018000000, status: 'allowed' }],
  });

  // Hire write dev with >3 ownedPaths + read reviewer
  await k.orchestrator.handleMcpTool(leadCtx, 'propose_staffing', {
    rows: [
      {
        handle: '开发',
        access: 'write',
        permission: 'auto_edit',
        model: { backend: 'codex', modelId: 'gpt-5', effort: null },
        charter: {
          responsibility: '实现核心功能',
          deliverables: [],
          ownedPaths: ['a/**', 'b/**', 'c/**', 'd/**', 'e/**'],
          forbidden: [],
          autoApproveCommands: [],
        },
        checks: [],
      },
      {
        handle: '审查',
        access: 'read',
        permission: 'read_only',
        model: { backend: 'antigravity', modelId: 'gemini-4', effort: null },
        charter: { responsibility: '独立审查', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
        checks: ['开发'],
      },
    ],
  });
  const dev = k.store.tasks.seatByHandle(task.id, '开发')!;
  const rev = k.store.tasks.seatByHandle(task.id, '审查')!;
  const devCtx = { taskId: task.id, seatId: dev.id, role: 'member' as const };
  const revCtx = { taskId: task.id, seatId: rev.id, role: 'member' as const };

  // 1. set_task_contract returns compact receipt without echoing full strings
  const longCriterion = '极长验收标准'.repeat(80);
  const contractRes = (await k.orchestrator.handleMcpTool(leadCtx, 'set_task_contract', {
    doneCriteria: [longCriterion, '次要标准'],
    constraints: ['硬约束一'],
    deliveryChecks: ['test'],
  })) as Record<string, unknown>;
  assert.equal(contractRes.ok, true);
  assert.equal(contractRes.doneCriteriaCount, 2);
  assert.deepEqual(contractRes.deliveryChecks, ['test']);
  assert.equal('contract' in contractRes, false);
  assert.equal(JSON.stringify(contractRes).includes(longCriterion), false);

  // 2. assign returns compact receipt without echoing multi-KB brief
  const hugeBrief = '详细背景与规范。'.repeat(500);
  const assigned = (await k.orchestrator.handleMcpTool(leadCtx, 'assign', {
    title: '测试派活',
    seatHandle: '开发',
    brief: hugeBrief,
    checkers: ['审查'],
  })) as Record<string, unknown>;
  assert.ok(typeof assigned.assignmentId === 'string');
  assert.equal(assigned.seatHandle, '开发');
  assert.equal(assigned.state, 'working');
  assert.equal('assignment' in assigned, false);
  assert.equal(JSON.stringify(assigned).includes(hugeBrief.slice(0, 40)), false);

  // 3. check_resources trims windowMinutes/fetchedAt/provenance and caps ownedPaths to 3 + ownedPathsCount
  const resources = (await k.orchestrator.handleMcpTool(leadCtx, 'check_resources', {
    refresh: false,
    includeScorecards: false,
    includeRoster: true,
  })) as {
    backends: Array<{ backend: string; pools: Array<Record<string, unknown> & { windows: Array<Record<string, unknown>> }> }>;
    activeSeats: Array<Record<string, unknown>>;
  };
  const codexPool = resources.backends.find((b) => b.backend === 'codex')!.pools[0]!;
  assert.equal('provenance' in codexPool, false);
  assert.equal('fetchedAt' in codexPool, false);
  assert.equal('windowMinutes' in codexPool.windows[0]!, false);
  assert.equal(codexPool.windows[0]!.remainingPct, 75);
  const devSeatRes = resources.activeSeats.find((s) => s.handle === '开发')!;
  assert.deepEqual(devSeatRes.ownedPaths, ['a/**', 'b/**', 'c/**']);
  assert.equal(devSeatRes.ownedPathsCount, 5);

  // 4. pending_decisions & resolve_decision return compact structures (no event wrapper, no duplicated answers/brief)
  const ask = (await k.orchestrator.handleMcpTool(devCtx, 'ask_user', {
    questions: [
      { question: '选方案？', options: ['方案A', '方案B'] },
      { question: '附带项？', options: ['日志', '指标'], multiSelect: true },
    ],
  })) as { seq: BoardSeq };
  const pending = (await k.orchestrator.handleMcpTool(leadCtx, 'pending_decisions', {})) as Array<Record<string, unknown>>;
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.seq, ask.seq);
  assert.equal(pending[0]!.kind, 'ask_user');
  assert.equal(pending[0]!.seatHandle, '开发');
  assert.equal('event' in pending[0]!, false);
  assert.equal(Array.isArray(pending[0]!.questions), true);

  const askMail = formatMailboxBatch(k.store, task.id, [ask.seq], true).text;
  assert.match(askMail, /选方案？/);
  assert.match(askMail, /方案A、方案B/);
  assert.match(askMail, /resolve_decision/);
  assert.doesNotMatch(askMail, /pending_decisions/);

  const ansRes = (await k.orchestrator.handleMcpTool(leadCtx, 'resolve_decision', {
    gateSeq: ask.seq,
    decision: 'answer',
    answers: [
      { questionIndex: 0, selectedOptions: ['方案A'] },
      { questionIndex: 1, selectedOptions: ['日志'] },
    ],
  })) as Record<string, unknown>;
  assert.equal(ansRes.gateSeq, ask.seq);
  assert.equal(ansRes.decision, 'answer');
  assert.equal(typeof ansRes.receiptSeq, 'number');
  assert.equal('answer' in ansRes, false);
  assert.equal('answers' in ansRes, false);

  // 5. board_read deduplication on review_verdict, review_check_result, report_done & noise filtering
  const aid = assigned.assignmentId as AssignmentId;
  const sub = (await k.orchestrator.handleMcpTool(devCtx, 'submit_for_review', {
    assignmentId: aid,
    summary: '完成初版实现',
  })) as { deliverySha: string; reviewRound: number };
  await waitFor(() => k.store.workflow.getAssignment(task.id, aid)?.state === 'in_review', 'candidate opened for review');
  await k.orchestrator.handleMcpTool(revCtx, 'review_verdict', {
    assignmentId: aid,
    round: 1,
    reviewedSha: sub.deliverySha,
    verdict: 'changes_requested',
    blockers: [{ file: 'src/x.ts', line: 12, repro: 'UNIQUE_REPRO_MARKER', why: 'UNIQUE_WHY_MARKER' }],
    suggestions: ['UNIQUE_SUGGESTION'],
  });
  const verdictEv = k.store.board.page(task.id, undefined, 50).find((e) => e.kind === 'review_verdict')!;
  const readVerdict = (await k.orchestrator.handleMcpTool(leadCtx, 'board_read', { seqs: [verdictEv.seq] })) as {
    events: Array<Record<string, unknown>>;
  };
  const rv = readVerdict.events[0]!;
  assert.equal('taskId' in rv, false);
  assert.equal('turnId' in rv, false);
  assert.equal('fromSnapshot' in rv, false);
  assert.deepEqual(rv.from, { kind: 'seat', handle: '审查', modelId: 'gemini-4' });
  // Body has 1-line summary only; blocker details live once in structured payload
  assert.equal(String(rv.body).includes('UNIQUE_REPRO_MARKER'), false);
  assert.equal(JSON.stringify(rv.payload).includes('UNIQUE_REPRO_MARKER'), true);

  // report_done: body keeps summary, payload keeps only assignmentId/committedSha without duplicating summary
  const longReport = '详细调研报告正文。'.repeat(200);
  const doneRes = (await k.orchestrator.handleMcpTool(revCtx, 'report_done', { summary: longReport })) as { seq: BoardSeq };
  const readDone = (await k.orchestrator.handleMcpTool(leadCtx, 'board_read', { seqs: [doneRes.seq] })) as {
    events: Array<Record<string, unknown>>;
  };
  assert.equal(String(readDone.events[0]!.body).includes('详细调研报告正文'), true);
  const donePayload = readDone.events[0]!.payload as Record<string, unknown>;
  assert.equal(donePayload.type, 'report_done');
  assert.equal('summary' in donePayload, false);

  // Noise system events skipped in cursor/default mode unless includeSystem=true, but preserved in exact seqs
  const beforeNoiseSeq = k.store.board.headSeq(task.id)!;
  const noiseRecalled = k.store.board.appendEvent({
    taskId: task.id,
    kind: 'system',
    from: { kind: 'kernel' },
    body: '已召回经验',
    payload: { type: 'experience_recalled', seatId: dev.id, seatHandle: '开发', entries: [] },
    createdAt: Date.now(),
  });
  const noisePrepared = k.store.board.appendEvent({
    taskId: task.id,
    kind: 'system',
    from: { kind: 'kernel' },
    body: '已准备验证提交',
    payload: { type: 'delivery_verification_started', assignmentId: aid, deliverySha: 'b'.repeat(40), previousDeliverySha: null },
    createdAt: Date.now(),
  });
  const noiseAuto = k.store.board.appendEvent({
    taskId: task.id,
    kind: 'system',
    from: { kind: 'kernel' },
    body: '自动放行汇总',
    payload: { type: 'auto_approval_summary', count: 3 },
    createdAt: Date.now(),
  });
  const noiseSeqs = [noiseRecalled.seq, noisePrepared.seq, noiseAuto.seq];
  const cursorDefault = (await k.orchestrator.handleMcpTool(leadCtx, 'board_read', { since: beforeNoiseSeq })) as {
    events: Array<{ seq: number }>;
    nextSince?: number;
  };
  assert.deepEqual(cursorDefault.events, []);
  // Trailing noise advances nextSince even when events is empty
  assert.equal(cursorDefault.nextSince, noiseAuto.seq);
  // Visible event AFTER noise events must be returned by small-limit since query (never trapped on empty page!)
  const visibleAfterNoise = (await k.orchestrator.handleMcpTool(devCtx, 'board_post', { text: '噪声后的新进展', silent: true })) as {
    seq: BoardSeq;
  };
  const smallPage = (await k.orchestrator.handleMcpTool(leadCtx, 'board_read', { since: beforeNoiseSeq, limit: 2 })) as {
    events: Array<{ seq: number; body: string }>;
    nextSince?: number;
  };
  // Noise is skipped; real facts (e.g. a member_stopped reminder written meanwhile) may precede the new post.
  assert.equal(smallPage.events.at(-1)?.seq, visibleAfterNoise.seq);
  assert.ok(smallPage.events.every((e) => !(noiseSeqs as number[]).includes(e.seq)));
  assert.equal(smallPage.nextSince, visibleAfterNoise.seq);

  const cursorWithSys = (await k.orchestrator.handleMcpTool(leadCtx, 'board_read', { since: beforeNoiseSeq, includeSystem: true })) as {
    events: Array<{ seq: number }>;
  };
  for (const s of noiseSeqs)
    assert.equal(
      cursorWithSys.events.some((e) => e.seq === s),
      true,
    );
  const exactNoise = (await k.orchestrator.handleMcpTool(leadCtx, 'board_read', { seqs: noiseSeqs })) as { events: Array<{ seq: number }> };
  assert.deepEqual(
    exactNoise.events.map((e) => e.seq),
    noiseSeqs,
  );

  // Oversized multi-question ask_user keeps question #1 visible and points lead to #seq / pending_decisions
  const longAsk = (await k.orchestrator.handleMcpTool(devCtx, 'ask_user', {
    questions: [
      { question: `第一题：${'非常长的背景说明'.repeat(130)}`, options: ['甲', '乙'] },
      { question: '第二题：补充选项', options: ['丙', '丁'] },
    ],
  })) as { seq: BoardSeq };
  const longAskMail = formatMailboxBatch(k.store, task.id, [longAsk.seq], true).text;
  assert.match(longAskMail, /1\. 第一题：/);
  assert.match(longAskMail, new RegExp(`#${longAsk.seq}.*pending_decisions`));
});

test('P0.5 review context, arbitration summary, and full author dispute -> lead arbitrate appeal loop', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-p05-loop-'));
  const repo = path.join(tmp, 'repo') as AbsPath;
  const wtRoot = path.join(tmp, 'wt') as AbsPath;
  fs.mkdirSync(repo, { recursive: true });
  await gitOrThrow(repo, ['init', '-b', 'main']);
  await gitOrThrow(repo, ['config', 'user.name', 'Test']);
  await gitOrThrow(repo, ['config', 'user.email', 'test@example.invalid']);
  fs.writeFileSync(path.join(repo, 'app.ts'), 'export const x = 1;\n');
  await gitOrThrow(repo, ['add', '-A']);
  await gitOrThrow(repo, ['commit', '-m', 'init']);

  const k = await createKernel({
    dbPath: ':memory:',
    worktreeRoot: wtRoot,
    startMcp: false,
    adapters: makeFakeAdapters(),
    orchestrator: { maxReviewRounds: 2 },
  });
  t.after(async () => {
    await k.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const { task } = await k.orchestrator.createTask({
    title: '申诉闭环测试',
    projectDir: repo,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'full_access',
  });
  const leadCtx = { taskId: task.id, seatId: task.leadSeatId, role: 'lead' as const };
  const [dev, rev] = await hireSeats(k.orchestrator, task.id, task.leadSeatId, [
    { handle: '作者', access: 'write', backend: 'codex', modelId: 'gpt-5' },
    { handle: '审查', access: 'read', backend: 'antigravity', modelId: 'gemini-4', checks: ['作者'] },
  ]);
  const devCtx = { taskId: task.id, seatId: dev!.id, role: 'member' as const };
  const revCtx = { taskId: task.id, seatId: rev!.id, role: 'member' as const };

  await k.orchestrator.handleMcpTool(leadCtx, 'set_task_contract', { doneCriteria: ['验收标准必须保留'] });
  const { assignmentId } = (await k.orchestrator.handleMcpTool(leadCtx, 'assign', {
    title: '测试派活',
    seatHandle: '作者',
    brief: '修改 app.ts',
    checkers: ['审查'],
  })) as { assignmentId: AssignmentId };
  const wtPath = k.store.runtime.worktree(task.id, dev!.id)!.path;
  fs.writeFileSync(path.join(wtPath, 'app.ts'), 'export const x = 2;\n');
  const sub = (await k.orchestrator.handleMcpTool(devCtx, 'submit_for_review', {
    assignmentId,
    summary: '已完成更新',
  })) as { deliverySha: string };
  const request = k.store.board.reviewRoundEvents(task.id, assignmentId, 1)[0]!;
  const reviewMail = formatMailboxBatch(k.store, task.id, [request.seq], false).text;
  assert.match(reviewMail, /已完成更新/);
  assert.match(reviewMail, /验收标准必须保留/);

  // Reviewer rejects with 3 blockers [A, B, C] -> author mail includes stable ids
  await k.orchestrator.handleMcpTool(revCtx, 'review_verdict', {
    assignmentId,
    round: 1,
    reviewedSha: sub.deliverySha,
    verdict: 'changes_requested',
    blockers: [
      { file: 'app.ts', line: 1, repro: '极端构造双进程竞争', why: '阻断A：假设跨进程同时写' },
      { file: 'app.ts', line: 2, repro: '极端构造手工篡改DB', why: '阻断B：超出任务范围' },
      { file: 'app.ts', line: 3, repro: '正常点击报错', why: '阻断C：真实功能缺陷' },
    ],
  });
  const rejectEv = k.store.board.page(task.id, undefined, 50).find((e) => e.kind === 'review_verdict')!;
  const authorMail = formatMailboxBatch(k.store, task.id, [rejectEv.seq], false).text;
  assert.match(authorMail, /\[申诉权\].*dispute.*blockerIds/);
  assert.match(authorMail, /\[BLOCKER #0 \| id=[0-9a-f]{8}\]/);
  assert.match(authorMail, new RegExp(`assignmentId=${assignmentId}.*round=1`));

  // board_read exposes stable blocker ids on review_verdict
  const authorVerdictRead = (await k.orchestrator.handleMcpTool(devCtx, 'board_read', { seqs: [rejectEv.seq] })) as {
    events: Array<{ payload: { blockers: Array<{ id: string; why: string }> } }>;
  };
  assert.equal(authorVerdictRead.events[0]!.payload.blockers.length, 3);
  const idC = authorVerdictRead.events[0]!.payload.blockers[2]!.id;
  assert.match(idC, /^[0-9a-f]{8}$/);

  // Invalid dispute round / out-of-range blockerIndices are rejected
  await assert.rejects(k.orchestrator.handleMcpTool(devCtx, 'dispute', { item: 'x', reason: 'y', assignmentId, round: 0 }), /round/);
  await assert.rejects(
    k.orchestrator.handleMcpTool(devCtx, 'dispute', { item: 'x', reason: 'y', assignmentId, round: 1, blockerIndices: [5] }),
    /无效的阻断项索引/,
  );

  // Order tested: dispute A -> lead arbitrates A FIRST -> THEN author disputes B using original feedback blockerIndices:[1]!
  const dispA = (await k.orchestrator.handleMcpTool(devCtx, 'dispute', {
    item: '阻断 #0 违背单进程架构前提',
    reason: 'AGENTS.md 明确单 SQLite 写入者，双进程并发不属于架构前提',
    assignmentId,
    round: 1,
    blockerIndices: [0],
  })) as { seq: BoardSeq; assignmentId: AssignmentId; round: number };
  assert.equal(dispA.assignmentId, assignmentId);
  assert.equal(dispA.round, 1);
  assert.equal(
    k.store.workflow.getAssignment(task.id, assignmentId)?.state,
    'arbitrating',
    "the author's dispute moves the round to arbitration",
  );

  const arbA = (await k.orchestrator.handleMcpTool(leadCtx, 'arbitrate', {
    assignmentId,
    decision: 'demote',
    disputeSeq: dispA.seq,
    rationale: '核实单进程前提，阻断A不成立降级为建议',
  })) as { state: string; demotedCount: number; remainingBlockers: number };
  assert.equal(arbA.demotedCount, 1);
  assert.equal(arbA.remainingBlockers, 2);

  // Re-disputing already-demoted A via original index [0] MUST fail with conflict
  await assert.rejects(
    k.orchestrator.handleMcpTool(devCtx, 'dispute', {
      item: '重复申诉 A',
      reason: '旧下标 0',
      assignmentId,
      round: 1,
      blockerIndices: [0],
    }),
    /已在先前仲裁中降级/,
  );

  // Disputing B AFTER A was already arbitrated, using original feedback blockerIndices:[1], MUST bind B (NOT C!)
  const dispB = (await k.orchestrator.handleMcpTool(devCtx, 'dispute', {
    item: '阻断 #1 超出任务范围',
    reason: '手工改库不属于正常使用路径',
    assignmentId,
    round: 1,
    blockerIndices: [1],
  })) as { seq: BoardSeq; assignmentId: AssignmentId; round: number };
  const leadDisputeMailB = formatMailboxBatch(k.store, task.id, [dispB.seq], true).text;
  assert.match(leadDisputeMailB, /\[申诉待仲裁\].*disputeSeq=/);
  assert.match(leadDisputeMailB, /\[1 \| id=[0-9a-f]{8}\] app\.ts:2 \| 阻断B：超出任务范围/);
  assert.doesNotMatch(leadDisputeMailB, /阻断C：真实功能缺陷/);
  assert.match(leadDisputeMailB, new RegExp(`assignmentId=${assignmentId}；round=1；disputeSeq=${dispB.seq}`));

  // A demotion without a target is rejected (bare positional indices are not accepted any more)
  await assert.rejects(
    k.orchestrator.handleMcpTool(leadCtx, 'arbitrate', { assignmentId, decision: 'demote', rationale: '没有指明降级哪一条' }),
    /demoteIds|disputeSeq|demoteAll|指定/,
  );

  // Arbitrating dispute #2 via disputeSeq accurately targets B (NOT C!), leaving C intact!
  const arbB = (await k.orchestrator.handleMcpTool(leadCtx, 'arbitrate', {
    assignmentId,
    decision: 'demote',
    disputeSeq: dispB.seq,
    rationale: '核实阻断B超出任务范围，降级为建议',
  })) as { state: string; demotedCount: number; remainingBlockers: number };
  assert.equal(arbB.demotedCount, 1);
  assert.equal(arbB.remainingBlockers, 1);
  assert.equal(arbB.state, 'arbitrating');
  const verdictAfter = k.store.workflow.verdicts(task.id, assignmentId, 1)[0]!;
  assert.deepEqual(
    verdictAfter.blockers.map((b) => b.why),
    ['阻断C：真实功能缺陷'],
  );
  assert.ok(verdictAfter.suggestions.some((s) => s.includes('阻断B：超出任务范围') && s.includes('核实阻断B超出任务范围')));
  assert.ok(!verdictAfter.suggestions.some((s) => s.includes('阻断C：真实功能缺陷')));

  // Re-arbitrating the already-demoted dispute #2 conflicts cleanly
  await assert.rejects(
    k.orchestrator.handleMcpTool(leadCtx, 'arbitrate', {
      assignmentId,
      decision: 'demote',
      disputeSeq: dispB.seq,
      rationale: '重复降级已降级阻断',
    }),
    /不在当前阻断列表中/,
  );

  // Author disputes remaining C directly using stable blockerIds -> lead arbitrates by demoteIds -> accepted!
  const dispC = (await k.orchestrator.handleMcpTool(devCtx, 'dispute', {
    item: '阻断 C 核实',
    reason: '已确认另行跟踪',
    assignmentId,
    round: 1,
    blockerIds: [idC],
  })) as { seq: BoardSeq };
  const mailC = formatMailboxBatch(k.store, task.id, [dispC.seq], true).text;
  assert.match(mailC, new RegExp(`id=${idC}\\] app\\.ts:3`));
  const arbC = (await k.orchestrator.handleMcpTool(leadCtx, 'arbitrate', {
    assignmentId,
    decision: 'demote',
    demoteIds: [idC],
    rationale: '确认 C 已另行处理，按稳定 ID 放行交付',
  })) as { state: string; demotedCount: number };
  assert.equal(arbC.state, 'accepted');
  assert.equal(arbC.demotedCount, 1);

  // The round limit reaches arbitration: the lead's mail carries the blockers inline and points to arbitrate
  const { assignmentId: aid2 } = (await k.orchestrator.handleMcpTool(leadCtx, 'assign', {
    title: '测试派活',
    seatHandle: '作者',
    brief: '二次测试'.repeat(300),
    checkers: ['审查'],
  })) as { assignmentId: AssignmentId };
  for (const r of [1, 2]) {
    fs.writeFileSync(path.join(wtPath, 'app.ts'), `export const x = ${r + 10};\n`);
    const s = (await k.orchestrator.handleMcpTool(devCtx, 'submit_for_review', { assignmentId: aid2, summary: `r${r}` })) as {
      deliverySha: string;
    };
    await k.orchestrator.handleMcpTool(revCtx, 'review_verdict', {
      assignmentId: aid2,
      round: r,
      reviewedSha: s.deliverySha,
      verdict: 'changes_requested',
      blockers: [{ file: 'app.ts', line: 1, repro: 'esc-repro', why: 'esc-why' }],
    });
  }
  assert.deepEqual(k.store.board.pendingGates(task.id, ['review_escalation']), []);
  const pendingEv = k.store.execution
    .kernelEventsOfType(task.id, 'arbitration_pending')
    .filter((e) => e.payload.assignmentId === aid2)
    .at(-1)!;
  const escMail = formatMailboxBatch(k.store, task.id, [pendingEv.seq as BoardSeq], true).text;
  assert.match(escMail, /esc-why/);
  assert.match(escMail, /arbitrate/);
  assert.match(escMail, new RegExp(`assignmentId=${aid2}`));
  const resolved = (await k.orchestrator.handleMcpTool(leadCtx, 'arbitrate', {
    assignmentId: aid2,
    decision: 'accept',
    rationale: '已知非关键项，豁免放行',
  })) as Record<string, unknown>;
  assert.deepEqual([resolved.assignmentId, resolved.decision, resolved.state], [aid2, 'accept', 'accepted']);
});

test('board_read skips empty-body tool-only segments when includeSteps=false while advancing cursor and preserving text/includeSteps=true', async (t) => {
  const adapters = makeFakeAdapters();
  adapters['claude-code'].autoFinish = false;
  const k = await createKernel({ dbPath: ':memory:', startMcp: false, adapters });
  t.after(async () => {
    await k.close();
  });

  const { task } = await k.orchestrator.createTask({
    title: 'board_read 空段落过滤测试',
    projectDir: null,
    lead: { backend: 'codex', modelId: 'm', effort: null },
    permission: 'full_access',
  });
  const leadCtx = { taskId: task.id, seatId: task.leadSeatId, role: 'lead' as const };
  const [dev] = await hireSeats(k.orchestrator, task.id, task.leadSeatId, [
    { handle: '开发', access: 'write', backend: 'claude-code', modelId: 'sonnet' },
  ]);
  const devCtx = { taskId: task.id, seatId: dev!.id, role: 'member' as const };

  await k.orchestrator.handleMcpTool(leadCtx, 'board_post', { to: ['开发'], text: '请开始排查' });
  await waitFor(() => adapters['claude-code'].sent.length === 1, 'dev turn started');
  const handle = adapters['claude-code'].sent[0]!.handle;
  const turnId = adapters['claude-code'].sent[0]!.turnId;
  const beforeSeq = k.store.board.headSeq(task.id)!;

  // 1 & 2: Two consecutive tool-only flushSegment events (segment=true, body="")
  adapters['claude-code'].emitEvent({
    type: 'tool_call',
    sessionId: handle.sessionId,
    backend: 'claude-code',
    turnId,
    at: 1001,
    toolCallId: 'tc_empty_1',
    name: 'read_file',
    kind: 'read',
    title: 'read a.ts',
    input: { Path: 'a.ts' },
    status: 'completed',
  });
  const post1 = (await k.orchestrator.handleMcpTool(devCtx, 'board_post', { silent: true, text: '日志一' })) as { seq: BoardSeq };

  adapters['claude-code'].emitEvent({
    type: 'tool_call',
    sessionId: handle.sessionId,
    backend: 'claude-code',
    turnId,
    at: 1002,
    toolCallId: 'tc_empty_2',
    name: 'read_file',
    kind: 'read',
    title: 'read b.ts',
    input: { Path: 'b.ts' },
    status: 'completed',
  });
  const post2 = (await k.orchestrator.handleMcpTool(devCtx, 'board_post', { silent: true, text: '日志二' })) as { seq: BoardSeq };

  // 3: Segment with text AND tool step (segment=true, non-empty body) -> MUST stay visible when includeSteps=false
  adapters['claude-code'].emitEvent({
    type: 'text_delta',
    sessionId: handle.sessionId,
    backend: 'claude-code',
    turnId,
    messageId: null,
    text: '段落含正文',
    at: 1003,
  });
  adapters['claude-code'].emitEvent({
    type: 'tool_call',
    sessionId: handle.sessionId,
    backend: 'claude-code',
    turnId,
    at: 1004,
    toolCallId: 'tc_text_1',
    name: 'read_file',
    kind: 'read',
    title: 'read c.ts',
    input: { Path: 'c.ts' },
    status: 'completed',
  });
  const post3 = (await k.orchestrator.handleMcpTool(devCtx, 'board_post', { silent: true, text: '日志三' })) as { seq: BoardSeq };

  // 4: Trailing tool-only flushSegment + non-segment tool-only turn_end final record
  adapters['claude-code'].emitEvent({
    type: 'tool_call',
    sessionId: handle.sessionId,
    backend: 'claude-code',
    turnId,
    at: 1005,
    toolCallId: 'tc_empty_tail',
    name: 'read_file',
    kind: 'read',
    title: 'read d.ts',
    input: { Path: 'd.ts' },
    status: 'completed',
  });
  // Flush trailing empty segment explicitly via a dummy board_post? Better: flush via handoff or finish after board_post
  // We'll finish first to test non-segment turnEnd, then append a trailing empty segment via another turn!
  adapters['claude-code'].finish(handle, 'end_turn');
  await waitFor(() => k.store.tasks.getSeat(task.id, dev!.id)?.runtime === 'idle', 'dev turn finished');

  // Also trigger a trailing empty segment with NO subsequent board_post body after it (by posting? board_post adds post after segment).
  // Append a trailing empty segment directly after a known marker to verify trailing cursor advancement!
  const allAfterTurn1 = k.store.board.eventsAfter(task.id, beforeSeq, 50);
  const segEvents = allAfterTurn1.filter((e) => e.kind === 'agent_message' && (e.payload as AgentMessagePayload | null)?.segment === true);
  assert.equal(segEvents.length, 3);
  const emptySeg1 = segEvents[0]!;
  const emptySeg2 = segEvents[1]!;
  const textSeg = segEvents[2]!;
  assert.equal(emptySeg1.body, '');
  assert.equal(emptySeg2.body, '');
  assert.equal(textSeg.body, '段落含正文');
  const finalToolOnly = allAfterTurn1.find(
    (e) => e.kind === 'agent_message' && (e.payload as AgentMessagePayload | null)?.turnEnd !== undefined,
  )!;
  assert.equal(finalToolOnly.body, '');
  assert.equal((finalToolOnly.payload as AgentMessagePayload).segment, undefined);

  const trailingEmptySeg = k.store.board.appendEvent({
    taskId: task.id,
    kind: 'agent_message',
    from: { kind: 'seat', seatId: dev!.id },
    body: '',
    payload: { segment: true, steps: [{ kind: 'tool', name: 'read_file', toolKind: 'read', title: 'read z.ts', status: 'completed' }] },
    createdAt: Date.now(),
  }) as BoardRecord;

  // A. Default since cursor (includeSteps=false): omits ALL 3 empty-body segment=true events, preserves textSeg, posts, and non-segment finalToolOnly; advances nextSince past trailingEmptySeg!
  const cursorRes = (await k.orchestrator.handleMcpTool(leadCtx, 'board_read', { since: beforeSeq })) as {
    events: Array<{ seq: BoardSeq; body: string }>;
    nextSince?: BoardSeq;
  };
  assert.deepEqual(
    cursorRes.events.map((e) => e.seq),
    [post1.seq, post2.seq, textSeg.seq, post3.seq, finalToolOnly.seq],
  );
  assert.equal(cursorRes.nextSince, trailingEmptySeg.seq);

  // Subsequent poll from returned nextSince returns empty and omits nextSince (never moves backwards)
  const pollNext = (await k.orchestrator.handleMcpTool(leadCtx, 'board_read', { since: cursorRes.nextSince })) as {
    events: Array<{ seq: BoardSeq }>;
    nextSince?: BoardSeq;
  };
  assert.deepEqual(pollNext.events, []);
  assert.equal(pollNext.nextSince, undefined);

  // B. Polling right before trailing empty segment advances nextSince past it even when events=[]
  const onlyTrailing = (await k.orchestrator.handleMcpTool(leadCtx, 'board_read', { since: finalToolOnly.seq })) as {
    events: Array<{ seq: BoardSeq }>;
    nextSince?: BoardSeq;
  };
  assert.deepEqual(onlyTrailing.events, []);
  assert.equal(onlyTrailing.nextSince, trailingEmptySeg.seq);

  // C. Small limit=1 across leading empty segments does not trap on empty page or drop post1
  const smallPage1 = (await k.orchestrator.handleMcpTool(leadCtx, 'board_read', { since: beforeSeq, limit: 1 })) as {
    events: Array<{ seq: BoardSeq }>;
    nextSince?: BoardSeq;
  };
  assert.deepEqual(
    smallPage1.events.map((e) => e.seq),
    [post1.seq],
  );
  assert.equal(smallPage1.nextSince, post1.seq);
  const smallPage2 = (await k.orchestrator.handleMcpTool(leadCtx, 'board_read', { since: smallPage1.nextSince, limit: 1 })) as {
    events: Array<{ seq: BoardSeq }>;
    nextSince?: BoardSeq;
  };
  assert.deepEqual(
    smallPage2.events.map((e) => e.seq),
    [post2.seq],
  );
  const smallPage3 = (await k.orchestrator.handleMcpTool(leadCtx, 'board_read', { since: smallPage2.nextSince, limit: 1 })) as {
    events: Array<{ seq: BoardSeq }>;
    nextSince?: BoardSeq;
  };
  assert.deepEqual(
    smallPage3.events.map((e) => e.seq),
    [textSeg.seq],
  );

  // D. Default page (no since, no seqs) with includeSteps=false skips trailing & mid empty segments
  const latestPage = (await k.orchestrator.handleMcpTool(leadCtx, 'board_read', { limit: 3 })) as {
    events: Array<{ seq: BoardSeq }>;
  };
  assert.deepEqual(
    latestPage.events.map((e) => e.seq),
    [textSeg.seq, post3.seq, finalToolOnly.seq],
  );

  // E. Exact seqs with includeSteps=false omits emptySeg1 while preserving textSeg
  const exactDefault = (await k.orchestrator.handleMcpTool(leadCtx, 'board_read', {
    seqs: [emptySeg1.seq, textSeg.seq],
  })) as { events: Array<{ seq: BoardSeq; body: string; payload?: unknown }> };
  assert.deepEqual(
    exactDefault.events.map((e) => e.seq),
    [textSeg.seq],
  );
  assert.equal(exactDefault.events[0]!.body, '段落含正文');
  assert.equal('payload' in exactDefault.events[0]!, false);

  // F. includeSteps=true keeps empty-body segment=true events and their steps across since, page, and seqs!
  const cursorWithSteps = (await k.orchestrator.handleMcpTool(leadCtx, 'board_read', {
    since: beforeSeq,
    includeSteps: true,
  })) as { events: Array<{ seq: BoardSeq; payload?: AgentMessagePayload }> };
  assert.equal(
    cursorWithSteps.events.some((e) => e.seq === emptySeg1.seq && e.payload?.segment === true && (e.payload.steps?.length ?? 0) > 0),
    true,
  );
  assert.equal(
    cursorWithSteps.events.some((e) => e.seq === trailingEmptySeg.seq),
    true,
  );

  const pageWithSteps = (await k.orchestrator.handleMcpTool(leadCtx, 'board_read', {
    limit: 2,
    includeSteps: true,
  })) as { events: Array<{ seq: BoardSeq }> };
  assert.deepEqual(
    pageWithSteps.events.map((e) => e.seq),
    [finalToolOnly.seq, trailingEmptySeg.seq],
  );

  const exactWithSteps = (await k.orchestrator.handleMcpTool(leadCtx, 'board_read', {
    seqs: [emptySeg1.seq, textSeg.seq],
    includeSteps: true,
  })) as { events: Array<{ seq: BoardSeq; payload?: AgentMessagePayload }> };
  assert.deepEqual(
    exactWithSteps.events.map((e) => e.seq),
    [emptySeg1.seq, textSeg.seq],
  );
  assert.equal(exactWithSteps.events[0]!.payload?.segment, true);
  assert.equal(exactWithSteps.events[0]!.payload?.steps?.length, 1);
});
