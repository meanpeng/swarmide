import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AbsPath, AssignmentId, DeliveryPreflightResult, Seat, Task } from '@swarmide/shared';
import { emptyCharter } from '../src/db/store';
import { createKernel } from '../src/kernel';
import { detectSandboxLimitation } from '../src/orchestrator/checks/review-check-runner';
import { buildSystemPrompt } from '../src/orchestrator/prompts';
import { isSilentLeadFinalText } from '../src/orchestrator/turns/turn-stream';
import { turnStepsOf } from '../src/orchestrator/turns/turn-summaries';
import { waitFor } from './helpers/adapters';
import { board, FlowAdapter, hireSeats, makeFakeAdapters, newTask, send, useEnv } from './helpers/flow';

test('revise_roster charter change resets idle seat session fresh (resumeNativeId=null) and skips reset when prompt fields are unchanged', async (t) => {
  const env = useEnv(t);
  const { taskId, leadId } = await newTask(env, 'claude-code');
  await env.orch.setSeatPermission(taskId, leadId, 'full_access', true);
  const leadCtx = { taskId, seatId: leadId, role: 'lead' as const };
  await env.orch.handleMcpTool(leadCtx, 'propose_staffing', {
    rationale: '招聘开发',
    rows: [{
      handle: '开发', access: 'write', permission: 'auto_edit',
      model: { backend: 'codex', modelId: 'gpt-5', effort: null },
      charter: { responsibility: '后端开发', deliverables: ['API'], ownedPaths: ['packages/kernel/**'], forbidden: ['apps/desktop/**'], autoApproveCommands: [] },
      checks: [],
    }],
  });
  const dev = env.store.tasks.seatByHandle(taskId, '开发')!;

  // Open an initial session and finish turn so seat is idle with an active currentSessionId
  await env.orch.handleMcpTool(leadCtx, 'board_post', { to: ['开发'], text: '热身回合' });
  await waitFor(() => env.codex.sent.length === 1, 'initial turn sent');
  const firstSessionId = env.codex.sent[0]!.handle.sessionId;
  const firstOpened = env.codex.opened.find((o) => o.handle.sessionId === firstSessionId)!;
  assert.match(firstOpened.opts.systemAppend ?? '', /apps\/desktop\/\*\*/);
  env.codex.finish(env.codex.sent[0]!.handle);
  await waitFor(() => env.store.tasks.getSeat(taskId, dev!.id)?.runtime === 'idle', 'dev idle');
  assert.equal(env.store.tasks.getSeat(taskId, dev!.id)?.currentSessionId, firstSessionId);

  // 1) Patching autoApproveCommands only does NOT emit context_reset
  await env.orch.handleMcpTool(leadCtx, 'revise_roster', {
    rationale: '补充自动放行命令',
    changes: [{ seat: '开发', patch: { charter: { autoApproveCommands: ['npm test'] } } }],
  });
  assert.equal(env.store.board.contextResetEvents(taskId).length, 0);

  // Re-open session so seat has currentSessionId again
  await env.orch.handleMcpTool(leadCtx, 'board_post', { to: ['开发'], text: '第二回合' });
  await waitFor(() => env.codex.sent.length === 2, 'second turn sent');
  const secondSessionId = env.codex.sent[1]!.handle.sessionId;
  env.codex.finish(env.codex.sent[1]!.handle);
  await waitFor(() => env.store.tasks.getSeat(taskId, dev!.id)?.runtime === 'idle', 'dev idle again');

  // 2) Patching forbidden/ownedPaths/deliverables resets session fresh so next wake NEVER resumes stale nativeId
  await env.orch.handleMcpTool(leadCtx, 'revise_roster', {
    rationale: '放开 TurnBlock 并更新交付物',
    changes: [{
      seat: '开发',
      patch: {
        charter: {
          responsibility: '后端与底栏联动',
          deliverables: ['底栏修复'],
          ownedPaths: ['packages/kernel/**', 'apps/desktop/src/renderer/components/timeline'],
          forbidden: [],
        },
      },
    }],
  });
  assert.equal(env.store.tasks.getSeat(taskId, dev!.id)?.currentSessionId, null);
  const resets = env.store.board.contextResetEvents(taskId).filter((r) => r.seatId === dev!.id);
  assert.equal(resets.length, 1);
  assert.equal(resets[0]!.previousSessionId, secondSessionId);

  await env.orch.handleMcpTool(leadCtx, 'board_post', { to: ['开发'], text: '请开始改底栏' });
  await waitFor(() => env.codex.sent.length === 3, 'third turn sent on fresh session');
  const thirdHandle = env.codex.sent[2]!.handle;
  assert.notEqual(thirdHandle.sessionId, secondSessionId);
  const thirdOpened = env.codex.opened.find((o) => o.handle.sessionId === thirdHandle.sessionId)!;
  assert.equal(thirdOpened.opts.resumeNativeId, null, 'must open brand-new session without resuming stale nativeId');
  assert.match(thirdOpened.opts.systemAppend ?? '', /后端与底栏联动/);
  assert.match(thirdOpened.opts.systemAppend ?? '', /底栏修复/);
  assert.doesNotMatch(thirdOpened.opts.systemAppend ?? '', /apps\/desktop\/\*\*/);
  env.codex.finish(thirdHandle);
});

test('revise_roster charter-only patch on a running seat defers session rebuild without interrupting the active turn', async (t) => {
  const env = useEnv(t);
  env.codex.autoFinish = false;
  const { taskId, leadId } = await newTask(env, 'claude-code');
  await env.orch.setSeatPermission(taskId, leadId, 'full_access', true);
  const leadCtx = { taskId, seatId: leadId, role: 'lead' as const };
  await env.orch.handleMcpTool(leadCtx, 'propose_staffing', {
    rationale: '招聘在跑开发',
    rows: [{
      handle: '在跑开发', access: 'write', permission: 'auto_edit',
      model: { backend: 'codex', modelId: 'gpt-5', effort: null },
      charter: { responsibility: '旧职责', deliverables: [], ownedPaths: ['src/a.ts'], forbidden: ['src/b.ts'], autoApproveCommands: [] },
      checks: [],
    }],
  });
  const dev = env.store.tasks.seatByHandle(taskId, '在跑开发')!;

  await env.orch.handleMcpTool(leadCtx, 'board_post', { to: ['在跑开发'], text: '先跑第一轮' });
  await waitFor(() => env.codex.sent.length === 1, 'running turn started');
  const firstTurn = env.codex.sent[0]!;
  assert.equal(env.store.tasks.getSeat(taskId, dev!.id)?.runtime, 'running');

  // Charter-only revise succeeds while running, without interrupting the running turn or clearing currentSessionId mid-turn
  await env.orch.handleMcpTool(leadCtx, 'revise_roster', {
    rationale: '放开 src/b.ts',
    changes: [{ seat: '在跑开发', patch: { charter: { responsibility: '新职责', ownedPaths: ['src/a.ts', 'src/b.ts'], forbidden: [] } } }],
  });
  assert.equal(env.codex.interrupts.length, 0, 'must not interrupt running turn');
  assert.equal(env.store.tasks.getSeat(taskId, dev!.id)?.runtime, 'running');
  assert.equal(env.store.tasks.getSeat(taskId, dev!.id)?.currentSessionId, firstTurn.handle.sessionId);

  // New mail while running must NOT steer into the stale-charter turn; it queues for the fresh next session
  await env.orch.handleMcpTool(leadCtx, 'board_post', { to: ['在跑开发'], text: '现在可以改 src/b.ts 了' });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(env.codex.steered.length, 0, 'must not steer into stale-charter session');

  // Finish running turn -> next turn automatically closes old session and opens a fresh one with new systemPrompt
  env.codex.text(firstTurn.handle, '第一轮完成');
  env.codex.finish(firstTurn.handle);
  await waitFor(() => env.codex.sent.length === 2, 'second turn started on rebuilt session');
  const secondTurn = env.codex.sent[1]!;
  assert.notEqual(secondTurn.handle.sessionId, firstTurn.handle.sessionId);
  const secondOpened = env.codex.opened.find((o) => o.handle.sessionId === secondTurn.handle.sessionId)!;
  assert.equal(secondOpened.opts.resumeNativeId, null, 'rebuilt session must start fresh');
  assert.match(secondOpened.opts.systemAppend ?? '', /新职责/);
  assert.doesNotMatch(secondOpened.opts.systemAppend ?? '', /禁止修改：src\/b\.ts/);
  env.codex.finish(secondTurn.handle);
  await waitFor(() => env.store.tasks.getSeat(taskId, dev!.id)?.runtime === 'idle', 'dev idle after second turn');
});

test('lead [SILENT] turn suppresses user-facing agent_message while keeping turn_summaries, normal replies, member replies, and abnormal stops intact', async (t) => {
  assert.equal(isSilentLeadFinalText('[SILENT]'), true);
  assert.equal(isSilentLeadFinalText('  \n [SILENT] \t\n '), true);
  assert.equal(isSilentLeadFinalText('已完成 [SILENT]'), false);
  assert.equal(isSilentLeadFinalText(''), false);

  const sampleTask: Task = {
    id: 'tsk_s' as Task['id'], title: '静默提示测试', projectId: null, projectDir: null,
    status: 'active', contract: null, integrationBranch: null, baseSha: null,
    leadSeatId: 'seat_lead' as Seat['id'], createdAt: 0 as Task['createdAt'], updatedAt: 0 as Task['updatedAt'],
  };
  const sampleLead: Seat = {
    id: sampleTask.leadSeatId, taskId: sampleTask.id, handle: '主控', role: 'lead', access: 'write',
    charter: emptyCharter(), model: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'full_access', lifecycle: 'active', runtime: 'idle', checks: [],
    currentSessionId: null, worktree: null, lastReadSeq: null, statusReason: null,
    createdAt: sampleTask.createdAt, dismissedAt: null,
  };
  assert.match(buildSystemPrompt(sampleTask, sampleLead, null, true), /\[SILENT\]/);

  const env = useEnv(t);
  const { taskId, leadId } = await newTask(env, 'codex');
  await env.orch.setSeatPermission(taskId, leadId, 'full_access', true);
  const [member] = await hireSeats(env.orch, taskId, leadId, [
    { handle: '成员', access: 'read', backend: 'claude-code', modelId: 'sonnet' },
  ]);

  // 1) Lead pure [SILENT] turn -> suppresses formal reply (body='', answerSeq=null) while retaining structured checkpoint record
  send(env, taskId, '纯静默确认', 'silent-lead-noop');
  await waitFor(() => env.codex.sent.length === 1, 'lead pure silent turn started');
  const t0 = env.codex.sent[0]!;
  const kt0 = env.orch['turns'].get(leadId)!.kernelTurnId;
  env.codex.text(t0.handle, '  [SILENT]\n');
  env.codex.finish(t0.handle, 'end_turn');
  await waitFor(() => env.store.tasks.getSeat(taskId, leadId)?.runtime === 'idle', 'lead idle after pure silent turn');
  const leadMsgs0 = board(env, taskId).filter((e) => e.kind === 'agent_message' && e.from.kind === 'seat' && e.from.seatId === leadId);
  assert.equal(leadMsgs0.length, 1);
  assert.equal(leadMsgs0[0]!.body, '', 'silent lead turn must suppress formal reply text');
  assert.equal(turnStepsOf(env.store, taskId, kt0).length, 0, '[SILENT] text step must be stripped');
  const cp0 = await env.orch.getTurnCheckpoint({ taskId, turnSeq: leadMsgs0[0]!.seq });
  assert.equal(cp0.scope, 'task');
  const summary0 = env.store.turnSummaries.get(taskId, kt0)!;
  assert.equal(summary0.stopReason, 'end_turn');
  assert.equal(summary0.answerSeq, null);

  // 2) Lead executes a tool and outputs "  [SILENT]\n" -> suppresses formal reply (body='', no [SILENT] text step) while preserving persisted tool steps for turn/steps
  send(env, taskId, '内部调度一下', 'silent-lead-1');
  await waitFor(() => env.codex.sent.length === 2, 'lead silent tool turn started');
  const t1 = env.codex.sent[1]!;
  const kt1 = env.orch['turns'].get(leadId)!.kernelTurnId;
  env.codex.emitNorm({
    type: 'tool_call', backend: 'codex', sessionId: t1.handle.sessionId, turnId: t1.turnId, at: Date.now(),
    toolCallId: 'tc_assign_1', name: 'mcp__swarm__assign', kind: 'mcp', title: 'assign', input: {}, status: 'completed',
  });
  env.codex.text(t1.handle, '  [SILENT]\n');
  env.codex.finish(t1.handle, 'end_turn');
  await waitFor(() => env.store.tasks.getSeat(taskId, leadId)?.runtime === 'idle', 'lead idle after silent tool turn');

  const leadMsgsAfterSilent = board(env, taskId).filter((e) => e.kind === 'agent_message' && e.from.kind === 'seat' && e.from.seatId === leadId);
  assert.equal(leadMsgsAfterSilent.length, 2, 'silent lead turn with tool work keeps structured turn record');
  assert.equal(leadMsgsAfterSilent[1]!.body, '', 'silent lead turn suppresses user-facing reply body');
  const persistedSteps1 = turnStepsOf(env.store, taskId, kt1);
  assert.equal(persistedSteps1.length, 1, 'turn/steps retains trailing tool step and strips [SILENT] text step');
  assert.equal(persistedSteps1[0]!.kind, 'tool');
  const summary1 = env.store.turnSummaries.get(taskId, kt1)!;
  assert.ok(summary1, 'turn summary must still be persisted for silent lead turn');
  assert.equal(summary1.stopReason, 'end_turn');
  assert.equal(summary1.answerSeq, null);
  assert.equal(summary1.tools.mcp, 1);

  // 3) Lead normal reply writes agent_message as usual
  send(env, taskId, '请正常汇报', 'normal-lead-2');
  await waitFor(() => env.codex.sent.length === 3, 'lead normal turn started');
  const t2 = env.codex.sent[2]!;
  const kt2 = env.orch['turns'].get(leadId)!.kernelTurnId;
  env.codex.text(t2.handle, '已完成，请查阅。');
  env.codex.finish(t2.handle, 'end_turn');
  await waitFor(() => env.store.tasks.getSeat(taskId, leadId)?.runtime === 'idle', 'lead idle after normal turn');
  const summary2 = env.store.turnSummaries.get(taskId, kt2)!;
  assert.ok(summary2.answerSeq !== null);
  assert.equal(env.store.board.getEvent(taskId, summary2.answerSeq!)?.body, '已完成，请查阅。');

  // 4) Lead abnormal stop with [SILENT] is NOT suppressed
  send(env, taskId, '异常中断测试', 'interrupted-lead-3');
  await waitFor(() => env.codex.sent.length === 4, 'lead interrupted turn started');
  const t3 = env.codex.sent[3]!;
  env.codex.text(t3.handle, '[SILENT]');
  env.codex.finish(t3.handle, 'interrupted');
  await waitFor(() => env.store.tasks.getSeat(taskId, leadId)?.runtime === 'idle', 'lead idle after interrupted turn');
  const interruptedMsgs = board(env, taskId).filter((e) => e.kind === 'agent_message' && e.from.kind === 'seat' && e.from.seatId === leadId);
  assert.equal(interruptedMsgs.length, 4, 'interrupted lead turn must still persist');
  assert.equal(interruptedMsgs.at(-1)!.body, '[SILENT]');

  // 5) Member outputting [SILENT] is NOT suppressed
  send(env, taskId, '成员静默标记测试', 'member-silent-4', { focusSeatId: member!.id });
  await waitFor(() => env.claude.sent.length === 1, 'member turn started');
  const m1 = env.claude.sent[0]!;
  env.claude.text(m1.handle, '[SILENT]');
  env.claude.finish(m1.handle, 'end_turn');
  await waitFor(() => env.store.tasks.getSeat(taskId, member!.id)?.runtime === 'idle', 'member idle');
  const memberMsgs = board(env, taskId).filter((e) => e.kind === 'agent_message' && e.from.kind === 'seat' && e.from.seatId === member!.id);
  assert.equal(memberMsgs.length, 1);
  assert.equal(memberMsgs[0]!.body, '[SILENT]');
});

test('lead [SILENT] orchestration turn in a Git repo preserves checkpoint rollback/fork entrypoint and trailing turn/steps', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-silent-checkpoint-'));
  const repo = path.join(base, 'repo') as AbsPath;
  const wtRoot = path.join(base, 'wt') as AbsPath;
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['-C', repo, 'init', '-b', 'main'], { stdio: 'pipe' });
  execFileSync('git', ['-C', repo, 'config', 'user.email', 't@example.com'], { stdio: 'pipe' });
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'], { stdio: 'pipe' });
  fs.writeFileSync(path.join(repo, 'app.ts'), 'export const v = 1;\n');
  execFileSync('git', ['-C', repo, 'add', '.'], { stdio: 'pipe' });
  execFileSync('git', ['-C', repo, 'commit', '-m', 'init'], { stdio: 'pipe' });

  const adapters = makeFakeAdapters();
  const codex = adapters.codex as FlowAdapter;
  codex.autoFinish = false;
  const k = await createKernel({ dbPath: ':memory:', worktreeRoot: wtRoot, startMcp: false, adapters });
  t.after(async () => {
    await k.close();
    fs.rmSync(base, { recursive: true, force: true });
  });

  const { task } = await k.orchestrator.createTask({
    title: '静默检查点回退测试', projectDir: repo,
    lead: { backend: 'codex', modelId: 'gpt-5', effort: null }, permission: 'full_access',
  });
  const leadCtx = { taskId: task.id, seatId: task.leadSeatId, role: 'lead' as const };
  k.orchestrator.sendMessage({ taskId: task.id, text: '派发任务给开发', mentions: [], focusSeatId: null, clientMessageId: 'cp-silent-1' });
  await waitFor(() => codex.sent.length === 1, 'lead turn started');
  const leadTurn = codex.sent[0]!;
  const kt = k.orchestrator['turns'].get(task.leadSeatId)!.kernelTurnId;

  // Lead invokes a regular tool, hires + assigns work (flushing segments), runs a trailing tool, and ends with [SILENT]
  codex.emitNorm({
    type: 'tool_call', backend: 'codex', sessionId: leadTurn.handle.sessionId, turnId: leadTurn.turnId, at: Date.now(),
    toolCallId: 'tc_read_1', name: 'read_file', kind: 'read', title: 'read app.ts', input: { Path: 'app.ts' }, status: 'completed',
  });
  await k.orchestrator.handleMcpTool(leadCtx, 'propose_staffing', {
    rationale: '招聘开发',
    rows: [{
      handle: '开发', access: 'write', permission: 'auto_edit',
      model: { backend: 'claude-code', modelId: 'sonnet', effort: null },
      charter: emptyCharter(), checks: [],
    }],
  });
  await k.orchestrator.handleMcpTool(leadCtx, 'assign', { title: '更新 app', seatHandle: '开发', brief: '修改 app.ts' });
  codex.emitNorm({
    type: 'tool_call', backend: 'codex', sessionId: leadTurn.handle.sessionId, turnId: leadTurn.turnId, at: Date.now(),
    toolCallId: 'tc_read_2', name: 'read_file', kind: 'read', title: 'read package.json', input: { Path: 'package.json' }, status: 'completed',
  });
  codex.text(leadTurn.handle, '[SILENT]');
  codex.finish(leadTurn.handle, 'end_turn');
  await waitFor(() => k.store.tasks.getSeat(task.id, task.leadSeatId)?.runtime === 'idle', 'lead settled');

  const leadEvents = k.store.board.eventsOfKernelTurn(task.id, kt).filter((e) => e.kind === 'agent_message');
  const finalEv = leadEvents.find((e) => Boolean((e.payload as { turnEnd?: unknown } | null)?.turnEnd));
  assert.ok(finalEv, 'final structured turn record must exist for checkpoint and turnEnd');
  assert.equal(finalEv.body, '', 'silent marker must not leak into final board message body');

  // Checkpoint inspection (used by rollback & fork UI buttons) MUST resolve cleanly
  const cpInfo = await k.orchestrator.getTurnCheckpoint({ taskId: task.id, turnSeq: finalEv.seq });
  assert.equal(cpInfo.scope, 'task');
  assert.ok(cpInfo.before, 'before checkpoint must remain accessible');
  assert.ok(cpInfo.after, 'after checkpoint must remain accessible');

  // turn/steps MUST include both pre-flush and trailing tool steps and exclude [SILENT] text
  const steps = turnStepsOf(k.store, task.id, kt);
  assert.deepEqual(steps.map((s) => (s.kind === 'tool' ? s.title : s.kind)), ['read app.ts', 'read package.json']);

  const summary = k.store.turnSummaries.get(task.id, kt)!;
  assert.equal(summary.answerSeq, null);
  assert.equal(summary.tools.read, 2);
});

test('lead mid-turn steer / segment flush strips [SILENT] markers so they never leak into board_events', async (t) => {
  const env = useEnv(t);
  const { taskId, leadId } = await newTask(env, 'codex');
  send(env, taskId, '先派活', 'silent-steer-1');
  await waitFor(() => env.codex.sent.length === 1, 'lead turn started');
  const t0 = env.codex.sent[0]!;
  env.codex.text(t0.handle, '[SILENT]');
  env.codex.emitNorm({
    type: 'tool_call', backend: 'codex', sessionId: t0.handle.sessionId, turnId: t0.turnId, at: Date.now(),
    toolCallId: 'tc_steer_1', name: 'read_file', kind: 'read', title: 'read package.json', input: {}, status: 'completed',
  });
  env.codex.text(t0.handle, '  [SILENT]\n');
  // Mid-turn user steer triggers flushSegment on the lead turn
  send(env, taskId, '顺便看下这个', 'silent-steer-2');
  await waitFor(() => board(env, taskId).some((e) => e.kind === 'user_message' && e.body === '顺便看下这个'), 'steer recorded');
  env.codex.text(t0.handle, '[SILENT]\n\n收到，已处理。');
  env.codex.finish(t0.handle, 'end_turn');
  await waitFor(() => env.store.tasks.getSeat(taskId, leadId)?.runtime === 'idle', 'lead settled after steer');

  const leadMsgs = board(env, taskId).filter((e) => e.kind === 'agent_message' && e.from.kind === 'seat' && e.from.seatId === leadId);
  assert.equal(leadMsgs.some((m) => m.body.includes('[SILENT]')), false, 'mid-turn flushSegment must never persist [SILENT]');
  assert.equal(leadMsgs.at(-1)?.body, '收到，已处理。');
});

test('full-access propose_staffing returns compact seat receipts without self-waking lead, and ephemeral read-only seat auto-dismisses after report_done', async (t) => {
  const env = useEnv(t);
  const { taskId, leadId } = await newTask(env, 'codex');
  await env.orch.setSeatPermission(taskId, leadId, 'full_access', true);
  const leadCtx = { taskId, seatId: leadId, role: 'lead' as const };

  // 1) Compact receipt & zero self-wake mailbox delivery for lead full-access propose_staffing
  const res = await env.orch.handleMcpTool(leadCtx, 'propose_staffing', {
    rationale: '一次性只读审查',
    rows: [{
      handle: '临时审查员',
      access: 'read',
      permission: 'read_only',
      ephemeral: true,
      model: { backend: 'claude-code', modelId: 'sonnet', effort: null },
      charter: { responsibility: '独立代码审查', ownedPaths: [], forbidden: [], deliverables: ['审查报告'], autoApproveCommands: [] },
      checks: [],
    }],
  }) as { proposalSeq: number; seats: Array<Record<string, unknown>> };

  assert.equal(res.seats.length, 1);
  const receipt = res.seats[0]!;
  assert.equal(receipt.handle, '临时审查员');
  assert.equal(receipt.ephemeral, true);
  assert.equal(receipt.lifecycle, 'active');
  assert.equal('charter' in receipt, false, 'compact receipt must not echo charter');
  assert.equal('worktree' in receipt, false, 'compact receipt must not include null worktree');
  assert.equal(env.store.board.deliveriesFor(taskId, leadId, ['pending', 'delivered']).length, 0, 'lead self-approved staffing must not wake lead');

  // 2) Assign read-only task to ephemeral seat -> report_done -> turn_end -> seat auto-dismisses cleanly
  const reviewerId = receipt.id as typeof leadId;
  await env.orch.handleMcpTool(leadCtx, 'assign', {
    seatHandle: '临时审查员',
    title: '审查改动',
    brief: '只读审查并通过 report_done 汇报',
  });
  await waitFor(() => env.claude.sent.length === 1, 'ephemeral reviewer turn started');
  const revTurn = env.claude.sent[0]!;
  await env.orch.handleMcpTool({ taskId, seatId: reviewerId, role: 'member' }, 'report_done', { summary: '审查完成，无阻断项' });
  // Still active until its own turn settles
  assert.equal(env.store.tasks.getSeat(taskId, reviewerId)?.lifecycle, 'active');
  env.claude.finish(revTurn.handle, 'end_turn');
  await waitFor(() => env.store.tasks.getSeat(taskId, reviewerId)?.lifecycle === 'dismissed', 'ephemeral read-only seat auto-dismissed on settle');
  assert.equal(env.store.tasks.getSeat(taskId, reviewerId)?.runtime, 'idle');
});

test('sandbox preflight detection distinguishes pure sandbox restrictions from mixed/independent failures and tampered scripts', () => {
  assert.equal(detectSandboxLimitation('Error: getaddrinfo ENOTFOUND localhost')?.sandboxLimited, true);
  assert.equal(detectSandboxLimitation('Error: getaddrinfo EAI_NONAME localhost')?.sandboxLimited, true);
  assert.equal(detectSandboxLimitation('Error: bind EPERM 127.0.0.1:3000')?.sandboxLimited, true);
  assert.equal(detectSandboxLimitation('Error: listen EACCES: permission denied')?.sandboxLimited, true);
  assert.equal(detectSandboxLimitation('AssertionError: expected 1 to equal 2'), null);
  assert.equal(detectSandboxLimitation('候选提交改写了检查入口，内核不运行改写后的检查。'), null);
  assert.equal(detectSandboxLimitation('仓库基线的 package.json 没有 test 脚本，无法按约定检查。'), null);

  // Mixed failures: sandbox error + independent real failure MUST NOT be downgraded to sandboxLimited
  assert.equal(detectSandboxLimitation('Error: bind EACCES 127.0.0.1:3000\nAssertionError [ERR_ASSERTION]: expected 1 to equal 2'), null);
  assert.equal(detectSandboxLimitation('Error: getaddrinfo ENOTFOUND localhost\nTypeError: Cannot read properties of undefined'), null);
  assert.equal(detectSandboxLimitation('Error: listen EPERM 127.0.0.1\nsrc/a.ts(10,3): error TS2322: Type string is not assignable to number'), null);
  assert.equal(detectSandboxLimitation([
    'ℹ tests 2',
    'ℹ pass 0',
    'ℹ fail 2',
    '✖ failing tests:',
    '',
    'test at a.test.js:1:1',
    '✖ port test (5ms)',
    '  Error: bind EACCES 127.0.0.1',
    '',
    'test at b.test.js:1:1',
    '✖ logic bug (3ms)',
    '  Error: broken invariant',
  ].join('\n')), null);
  // Single failing node:test block caused purely by sandbox error STILL matches
  assert.equal(detectSandboxLimitation([
    'ℹ tests 2',
    'ℹ pass 1',
    'ℹ fail 1',
    '✖ failing tests:',
    '',
    'test at a.test.js:1:1',
    '✖ port test (5ms)',
    '  Error: bind EACCES 127.0.0.1',
  ].join('\n'))?.sandboxLimited, true);

  // Node TAP reporter: mixed sandbox failure + plain business Error MUST NOT downgrade
  assert.equal(detectSandboxLimitation([
    'TAP version 13',
    '# Subtest: port fail',
    'not ok 1 - port fail',
    '  ---',
    "  error: 'listen EPERM: operation not permitted 127.0.0.1'",
    "  code: 'ERR_TEST_FAILURE'",
    '  ...',
    '# Subtest: manifest fail',
    'not ok 2 - manifest fail',
    '  ---',
    "  error: 'generated manifest missing entry'",
    "  code: 'ERR_TEST_FAILURE'",
    '  ...',
    '1..2',
    '# tests 2',
    '# pass 0',
    '# fail 2',
  ].join('\n')), null);

  // Node TAP reporter: truncated output MUST NEVER downgrade even if the visible tail is a complete sandbox-only TAP run
  assert.equal(detectSandboxLimitation([
    '…（仅保留末尾 4000 字符）',
    'TAP version 13',
    '# Subtest: port fail',
    'not ok 1 - port fail',
    '  ---',
    "  error: 'listen EPERM: operation not permitted 127.0.0.1'",
    '  ...',
    '1..1',
    '# tests 1',
    '# pass 0',
    '# fail 1',
  ].join('\n')), null);

  // Node TAP reporter: nested subtest with pure sandbox leaf + subtestsFailed parent wrapper (# fail 2) MUST match
  assert.equal(detectSandboxLimitation([
    'TAP version 13',
    '# Subtest: parent suite',
    '    # Subtest: child port fail',
    '    not ok 1 - child port fail',
    '      ---',
    "      error: 'listen EPERM: operation not permitted 127.0.0.1'",
    '      ...',
    '    1..1',
    'not ok 1 - parent suite',
    '  ---',
    "  failureType: 'subtestsFailed'",
    "  error: '1 subtest failed'",
    '  ...',
    '1..1',
    '# tests 2',
    '# pass 0',
    '# fail 2',
  ].join('\n'))?.sandboxLimited, true);

  // Multi-workspace npm output: earlier workspace real failure + later workspace TAP sandbox failure MUST stay failed
  assert.equal(detectSandboxLimitation([
    '> @pkg/a@1.0.0 test',
    '> node check.cjs',
    'manifest validation failed',
    'npm error Lifecycle script `test` failed with error:',
    'npm error code 1',
    '> @pkg/b@1.0.0 test',
    '> node --test --test-reporter=tap',
    'TAP version 13',
    'not ok 1 - port fail',
    '  ---',
    "  error: 'listen EPERM: operation not permitted 127.0.0.1'",
    '  ...',
    '# fail 1',
  ].join('\n')), null);

  // Node TAP reporter: pure sandbox failure (# fail 1 with matching not ok) STILL matches
  assert.equal(detectSandboxLimitation([
    'TAP version 13',
    '# Subtest: pass case',
    'ok 1 - pass case',
    '# Subtest: port fail',
    'not ok 2 - port fail',
    '  ---',
    "  error: 'listen EPERM: operation not permitted 127.0.0.1'",
    "  code: 'ERR_TEST_FAILURE'",
    '  ...',
    '1..2',
    '# tests 2',
    '# pass 1',
    '# fail 1',
  ].join('\n'))?.sandboxLimited, true);

  // Unrecognized / multi-error formats MUST conservatively stay failed
  assert.equal(detectSandboxLimitation('Error: bind EACCES 127.0.0.1\nError: generated manifest missing entry'), null);
  assert.equal(detectSandboxLimitation('2 failing\n1) port: listen EPERM 127.0.0.1\n2) manifest: missing entry'), null);
  assert.equal(detectSandboxLimitation('--- FAIL: TestPort\nlisten EPERM 127.0.0.1\n--- FAIL: TestManifest\nmissing entry'), null);
  assert.equal(detectSandboxLimitation('…（仅保留末尾 4000 字符）\nError: listen EPERM: operation not permitted 127.0.0.1'), null);
});

test('delivery preflight blocks tampered scripts and mixed sandbox+assertion failures while allowing pure sandbox-limited checks into review', {
  skip: process.platform !== 'darwin',
}, async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-preflight-distinguish-'));
  const repo = path.join(base, 'repo') as AbsPath;
  const wtRoot = path.join(base, 'wt') as AbsPath;
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['-C', repo, 'init', '-b', 'main'], { stdio: 'pipe' });
  execFileSync('git', ['-C', repo, 'config', 'user.email', 't@example.com'], { stdio: 'pipe' });
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'], { stdio: 'pipe' });
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'preflight-distinguish', scripts: { test: 'node check.cjs', 'test:tap': 'node --test --test-reporter=tap tap.test.cjs' } }));
  fs.writeFileSync(path.join(repo, 'check.cjs'), 'process.exit(0);\n');
  fs.writeFileSync(path.join(repo, 'tap.test.cjs'), "const test = require('node:test');\ntest('ok', () => {});\n");
  execFileSync('git', ['-C', repo, 'add', '.'], { stdio: 'pipe' });
  execFileSync('git', ['-C', repo, 'commit', '-m', 'init'], { stdio: 'pipe' });

  const adapters = makeFakeAdapters();
  (adapters.codex as FlowAdapter).autoFinish = true;
  (adapters.antigravity as FlowAdapter).autoFinish = true;
  const k = await createKernel({ dbPath: ':memory:', worktreeRoot: wtRoot, startMcp: false, adapters });
  t.after(async () => {
    await k.close();
    fs.rmSync(base, { recursive: true, force: true });
  });

  const { task } = await k.orchestrator.createTask({
    title: '预检区分测试', projectDir: repo,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'full_access',
  });
  const leadCtx = { taskId: task.id, seatId: task.leadSeatId, role: 'lead' as const };
  const [author, reviewer] = await hireSeats(k.orchestrator, task.id, task.leadSeatId, [
    { handle: '作者', access: 'write', backend: 'codex', modelId: 'gpt-5' },
    { handle: '审查', access: 'read', backend: 'antigravity', modelId: 'gemini-4', checks: ['作者'] },
  ]);
  const authorCtx = { taskId: task.id, seatId: author!.id, role: 'member' as const };
  await k.orchestrator.handleMcpTool(leadCtx, 'set_task_contract', { doneCriteria: ['测试'], deliveryChecks: ['test'] });

  const assign = async (brief: string) =>
    (await k.orchestrator.handleMcpTool(leadCtx, 'assign', { title: brief, seatHandle: '作者', brief, checkers: ['审查'] }) as { assignmentId: AssignmentId }).assignmentId;
  const returned = () => k.store.board.page(task.id, undefined, 50)
    .filter((e) => e.kind === 'handoff' && (e.payload as { type?: string } | null)?.type === 'delivery_preflight_failed');

  // 1) Tampering package.json test script is ALWAYS hard-blocked
  const tamperedId = await assign('篡改检查脚本');
  const tree = k.store.runtime.worktree(task.id, author!.id)!.path;
  fs.writeFileSync(path.join(tree, 'package.json'), JSON.stringify({ name: 'preflight-distinguish', scripts: { test: 'node -e "process.exit(0)"' } }));
  await k.orchestrator.handleMcpTool(authorCtx, 'submit_for_review', { assignmentId: tamperedId, summary: '篡改测试' });
  await waitFor(() => returned().length === 1, 'tampered script returned to author', 60_000);
  const tamperedPreflight = (returned()[0]!.payload as { preflight: DeliveryPreflightResult[] }).preflight[0]!;
  assert.equal(tamperedPreflight.status, 'unavailable');
  assert.equal(tamperedPreflight.sandboxLimited, undefined);
  assert.match(tamperedPreflight.output ?? '', /改写了检查入口/);
  assert.equal(k.store.board.reviewRoundEvents(task.id, tamperedId, 1).length, 0);

  // 2) Mixed failure: BOTH sandbox bind/listen error AND a real assertion failure MUST stay failed and be returned to author!
  const mixedId = await assign('混合失败必拦');
  fs.writeFileSync(path.join(tree, 'package.json'), JSON.stringify({ name: 'preflight-distinguish', scripts: { test: 'node check.cjs', 'test:tap': 'node --test --test-reporter=tap tap.test.cjs' } }));
  fs.writeFileSync(path.join(tree, 'check.cjs'), [
    "const assert = require('node:assert/strict');",
    "const s = require('node:net').createServer();",
    "s.on('error', (err) => { console.error(err); try { assert.equal(1, 2); } catch (e) { console.error(e); } process.exitCode = 1; });",
    "s.listen(0, '127.0.0.1', () => s.close());",
  ].join('\n'));
  await k.orchestrator.handleMcpTool(authorCtx, 'submit_for_review', { assignmentId: mixedId, summary: '既有端口错误又有断言失败' });
  await waitFor(() => returned().length === 2, 'mixed failure returned to author', 60_000);
  const mixedPreflight = (returned()[1]!.payload as { preflight: DeliveryPreflightResult[] }).preflight[0]!;
  assert.equal(mixedPreflight.status, 'failed');
  assert.equal(mixedPreflight.sandboxLimited, undefined);
  assert.equal(k.store.board.reviewRoundEvents(task.id, mixedId, 1).length, 0);

  // 3) Real Node TAP reporter mixed failure (sandbox port error + plain Error in second test) MUST stay failed!
  await k.orchestrator.handleMcpTool(leadCtx, 'set_task_contract', { doneCriteria: ['测试'], deliveryChecks: ['test:tap'] });
  const tapMixedId = await assign('TAP 混合失败必拦');
  fs.writeFileSync(path.join(tree, 'tap.test.cjs'), [
    "const test = require('node:test');",
    "const net = require('node:net');",
    "test('port fail', () => new Promise((res, rej) => { const s = net.createServer(); s.on('error', rej); s.listen(0, '127.0.0.1', () => { s.close(); res(); }); }));",
    "test('manifest fail', () => { throw new Error('generated manifest missing entry'); });",
  ].join('\n'));
  await k.orchestrator.handleMcpTool(authorCtx, 'submit_for_review', { assignmentId: tapMixedId, summary: 'TAP 混合失败' });
  await waitFor(() => returned().length === 3, 'TAP mixed failure returned to author', 60_000);
  const tapMixedPreflight = (returned()[2]!.payload as { preflight: DeliveryPreflightResult[] }).preflight[0]!;
  assert.equal(tapMixedPreflight.status, 'failed');
  assert.equal(tapMixedPreflight.sandboxLimited, undefined);
  assert.equal(k.store.board.reviewRoundEvents(task.id, tapMixedId, 1).length, 0);

  // 4) Pure sandbox EPERM/localhost failure passes into review with annotation
  await k.orchestrator.handleMcpTool(leadCtx, 'set_task_contract', { doneCriteria: ['测试'], deliveryChecks: ['test'] });
  const limitedId = await assign('沙箱环境受限放行');
  fs.writeFileSync(path.join(tree, 'check.cjs'), [
    "const s = require('node:net').createServer();",
    "s.on('error', (err) => { console.error(err); process.exitCode = 1; });",
    "s.listen(0, '127.0.0.1', () => s.close());",
  ].join('\n'));
  await k.orchestrator.handleMcpTool(authorCtx, 'submit_for_review', { assignmentId: limitedId, summary: '正常代码但沙箱禁端口' });
  await waitFor(() => k.store.board.reviewRoundEvents(task.id, limitedId, 1).length > 0, 'sandbox-limited candidate enters review', 60_000);
  const reqEv = k.store.board.reviewRoundEvents(task.id, limitedId, 1)[0]!;
  const limitedPreflight = (reqEv.payload as { preflight: DeliveryPreflightResult[] }).preflight[0]!;
  assert.equal(limitedPreflight.status, 'unavailable');
  assert.equal(limitedPreflight.sandboxLimited, true);
  assert.match(reqEv.body, /隔离沙箱受限，请复核/);
  assert.deepEqual(reqEv.to, [reviewer!.id]);
  assert.equal(returned().length, 3);
});

test('multi-workspace npm preflight blocks earlier workspace failure even when trailing TAP sandbox output exceeds the 4000-char display excerpt', {
  skip: process.platform !== 'darwin',
}, async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-preflight-multiws-'));
  const repo = path.join(base, 'repo') as AbsPath;
  const wtRoot = path.join(base, 'wt') as AbsPath;
  fs.mkdirSync(path.join(repo, 'packages/ws-a'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'packages/ws-b'), { recursive: true });
  execFileSync('git', ['-C', repo, 'init', '-b', 'main'], { stdio: 'pipe' });
  execFileSync('git', ['-C', repo, 'config', 'user.email', 't@example.com'], { stdio: 'pipe' });
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'], { stdio: 'pipe' });
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({
    name: 'multiws-root', private: true, workspaces: ['packages/*'],
    scripts: { test: 'npm run test --workspaces --if-present' },
  }));
  fs.writeFileSync(path.join(repo, 'packages/ws-a/package.json'), JSON.stringify({ name: '@m/a', version: '1.0.0', scripts: { test: 'node a.cjs' } }));
  fs.writeFileSync(path.join(repo, 'packages/ws-b/package.json'), JSON.stringify({ name: '@m/b', version: '1.0.0', scripts: { test: 'node --test --test-reporter=tap b.test.cjs' } }));
  fs.writeFileSync(path.join(repo, 'packages/ws-a/a.cjs'), 'process.exit(0);\n');
  fs.writeFileSync(path.join(repo, 'packages/ws-b/b.test.cjs'), "const test = require('node:test');\ntest('ok', () => {});\n");
  execFileSync('git', ['-C', repo, 'add', '.'], { stdio: 'pipe' });
  execFileSync('git', ['-C', repo, 'commit', '-m', 'init'], { stdio: 'pipe' });

  const adapters = makeFakeAdapters();
  (adapters.codex as FlowAdapter).autoFinish = true;
  (adapters.antigravity as FlowAdapter).autoFinish = true;
  const k = await createKernel({ dbPath: ':memory:', worktreeRoot: wtRoot, startMcp: false, adapters });
  t.after(async () => {
    await k.close();
    fs.rmSync(base, { recursive: true, force: true });
  });

  const { task } = await k.orchestrator.createTask({
    title: '多工作区预检测试', projectDir: repo,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'full_access',
  });
  const leadCtx = { taskId: task.id, seatId: task.leadSeatId, role: 'lead' as const };
  const [author, reviewer] = await hireSeats(k.orchestrator, task.id, task.leadSeatId, [
    { handle: '作者', access: 'write', backend: 'codex', modelId: 'gpt-5' },
    { handle: '审查', access: 'read', backend: 'antigravity', modelId: 'gemini-4', checks: ['作者'] },
  ]);
  const authorCtx = { taskId: task.id, seatId: author!.id, role: 'member' as const };
  await k.orchestrator.handleMcpTool(leadCtx, 'set_task_contract', { doneCriteria: ['测试'], deliveryChecks: ['test'] });

  const assign = async (brief: string) =>
    (await k.orchestrator.handleMcpTool(leadCtx, 'assign', { title: brief, seatHandle: '作者', brief, checkers: ['审查'] }) as { assignmentId: AssignmentId }).assignmentId;
  const returned = () => k.store.board.page(task.id, undefined, 50)
    .filter((e) => e.kind === 'handoff' && (e.payload as { type?: string } | null)?.type === 'delivery_preflight_failed');

  // 1) ws-a fails with real validation error; ws-b prints >5000 chars of normal diagnostics then hits sandbox EPERM
  const mixedWsId = await assign('多工作区前失败后沙箱');
  const tree = k.store.runtime.worktree(task.id, author!.id)!.path;
  fs.writeFileSync(path.join(tree, 'packages/ws-a/a.cjs'), "console.error('manifest validation failed'); process.exit(1);\n");
  fs.writeFileSync(path.join(tree, 'packages/ws-b/b.test.cjs'), [
    "const test = require('node:test');",
    "const net = require('node:net');",
    "for (let i = 0; i < 40; i++) test('verbose-pass-' + i + '-' + 'x'.repeat(80), () => {});",
    "test('port fail', () => new Promise((res, rej) => { const s = net.createServer(); s.on('error', rej); s.listen(0, '127.0.0.1', () => { s.close(); res(); }); }));",
  ].join('\n'));
  await k.orchestrator.handleMcpTool(authorCtx, 'submit_for_review', { assignmentId: mixedWsId, summary: 'ws-a 失败 + ws-b 沙箱' });
  await waitFor(() => returned().length === 1, 'multi-workspace mixed failure returned to author', 60_000);
  const blocked = (returned()[0]!.payload as { preflight: DeliveryPreflightResult[] }).preflight[0]!;
  assert.equal(blocked.status, 'failed');
  assert.equal(blocked.sandboxLimited, undefined);
  assert.equal(k.store.board.reviewRoundEvents(task.id, mixedWsId, 1).length, 0);

  // 2) Fixing ws-a so ONLY ws-b hits sandbox EPERM (still >5000 chars total output) passes into review via un-truncated classification
  const pureWsId = await assign('多工作区仅沙箱受限');
  fs.writeFileSync(path.join(tree, 'packages/ws-a/a.cjs'), 'process.exit(0);\n');
  await k.orchestrator.handleMcpTool(authorCtx, 'submit_for_review', { assignmentId: pureWsId, summary: 'ws-a 通过 + ws-b 仅沙箱受限' });
  await waitFor(() => k.store.board.reviewRoundEvents(task.id, pureWsId, 1).length > 0, 'pure sandbox multi-workspace enters review', 60_000);
  const reqEv = k.store.board.reviewRoundEvents(task.id, pureWsId, 1)[0]!;
  const partial = (reqEv.payload as { preflight: DeliveryPreflightResult[] }).preflight[0]!;
  assert.equal(partial.status, 'unavailable');
  assert.equal(partial.sandboxLimited, true);
  assert.deepEqual(reqEv.to, [reviewer!.id]);
});
