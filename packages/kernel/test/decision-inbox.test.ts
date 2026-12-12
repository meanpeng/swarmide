import { gatesInLane } from './helpers/attention';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AssignmentId, BoardRecord, BoardSeq, NormEvent, QuotaBlockedGatePayload } from '@swarmide/shared';
import { KernelError } from '../src/errors';
import { Coordinator as Orchestrator } from '../src/orchestrator/coordinator';
import { formatMailboxBatch } from '../src/orchestrator/prompts';
import { RpcDispatcher } from '../src/rpc/dispatcher';
import { waitFor } from './helpers/adapters';
import { board, hireSeats, makeEnv, newTask, send, type Env } from './helpers/flow';

const RESET_AT = new Date();
RESET_AT.setDate(RESET_AT.getDate() + 1);
RESET_AT.setHours(14, 40, 0, 0);
const quotaGates = (env: Env, taskId: Parameters<Env['store']['tasks']['getTask']>[0]): BoardRecord[] =>
  board(env, taskId).filter((e) => (e.payload as { type?: string } | null)?.type === 'quota_blocked');

async function blockLead(env: Env, resetsAt: number | null = RESET_AT.getTime()) {
  env.store.runtime.insertQuota({
    backend: 'claude-code',
    group: null,
    plan: null,
    provenance: 'reported',
    fetchedAt: Date.now(),
    windows: [{ name: 'five_hour', windowMinutes: 300, usedFraction: 1, resetsAt, status: 'exhausted' }],
  });
  const { taskId, leadId } = await newTask(env, 'claude-code');
  send(env, taskId, '开工', 'q0');
  await waitFor(() => env.claude.sent.length === 1, 'lead turn');
  env.claude.finish(env.claude.sent[0]!.handle, 'quota_exhausted');
  return { taskId, leadId };
}

test('decision inbox: quota_blocked card (local time, wait/switch/startup reconcile) & plain-language review receipts', async () => {
  const env = makeEnv();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-inbox-'));
  try {
    const { taskId, leadId } = await blockLead(env);
    const [gate] = quotaGates(env, taskId);
    assert.ok(gate);
    assert.match(gate.body, /14:40/);
    assert.doesNotMatch(gate.body, /\d{4}-\d{2}-\d{2}T|seat_|asg_/);
    assert.deepEqual(
      gatesInLane(env.orch.getTaskSnapshot(taskId), 'decision')!.map((g) => g.detail.type),
      ['quota_blocked'],
    );

    // RPC gate/decideQuotaBlocked wait is idempotent
    const rpc = new RpcDispatcher(env.orch);
    const frames: unknown[] = [];
    const conn = rpc.attach((f) => frames.push(f));
    await conn.handleFrame({
      kind: 'req',
      id: 1,
      method: 'gate/decideQuotaBlocked',
      params: { taskId, gateSeq: gate.seq, decision: 'wait' },
    });
    const res = (frames as { kind: string; id: number; ok: boolean; result: { receiptSeq: BoardSeq } }[]).find(
      (f) => f.kind === 'res' && f.id === 1,
    )!;
    assert.ok(res.ok);
    const again = env.orch.decideQuotaBlocked({ taskId, gateSeq: gate.seq, decision: 'wait' });
    assert.equal(again.receiptSeq, res.result.receiptSeq);
    conn.detach();

    // Blocked member -> switching model resolves gate as switched; waiting afterwards conflicts
    const t2 = await newTask(env, 'antigravity');
    const [member] = await hireSeats(env.orch, t2.taskId, t2.leadId, [
      { handle: '甲', access: 'read', backend: 'claude-code', modelId: 'm' },
    ]);
    send(env, t2.taskId, '@甲 做事', 'm1', { mentions: [{ seatId: member!.id, handle: '甲', start: 0, end: 2 }] });
    await waitFor(() => env.claude.sent.length === 2, 'member turn');
    env.claude.finish(env.claude.sent[1]!.handle, 'quota_exhausted');
    const [g2] = quotaGates(env, t2.taskId);
    assert.deepEqual(g2!.to, [t2.leadId]);
    await env.orch.setSeatModel(t2.taskId, member!.id, { backend: 'codex', modelId: 'gpt-x', effort: null });
    assert.equal((env.store.board.getEvent(t2.taskId, g2!.seq)!.payload as QuotaBlockedGatePayload).decision, 'switched');
    assert.throws(
      () => env.orch.decideQuotaBlocked({ taskId: t2.taskId, gateSeq: g2!.seq, decision: 'wait' }),
      (e: unknown) => e instanceof KernelError && e.code === 'conflict',
    );

    // Startup reconciliation expires dead approvals
    const t3 = await newTask(env, 'claude-code');
    send(env, t3.taskId, '跑一下', 'a1');
    await waitFor(() => env.claude.sent.length === 3, 'third turn');
    env.claude.emitNorm({
      type: 'approval_request',
      sessionId: env.claude.sent[2]!.handle.sessionId,
      backend: 'claude-code',
      turnId: null,
      at: Date.now(),
      nativeRequestId: 'n1',
      toolCallId: null,
      title: 'Run build',
      command: 'npm run build',
      paths: [],
      rawInput: { tool: 'Bash', kind: 'command', swarmTool: false, input: { command: 'npm run build' } },
      options: [],
    } as NormEvent);
    const restarted = new Orchestrator(
      env.store,
      { 'claude-code': env.claude, codex: env.codex, antigravity: env.agy },
      env.worktrees,
      null,
      {},
    );
    await restarted.reconcileOnStartup();
    assert.equal(env.store.workflow.pendingApprovals(t3.taskId).length, 0);
    await restarted.shutdown();

    // Plain-language review_request keeps tool IDs only in mailbox text
    const [author, checker] = await hireSeats(env.orch, t2.taskId, t2.leadId, [
      { handle: '作者', access: 'read', backend: 'codex', modelId: 'm' },
      { handle: '审查', access: 'read', backend: 'codex', modelId: 'm' },
    ]);
    const mcp = (seatId: typeof leadId, role: 'lead' | 'member', tool: string, args: Record<string, unknown>) =>
      env.orch.handleMcpTool({ taskId: t2.taskId, seatId, role }, tool, args);
    await mcp(t2.leadId, 'lead', 'assign', {
      title: '测试派活',
      seatHandle: '作者',
      brief: '做点事',
      checkers: ['审查'],
      allowExtraReviewRound: true,
    });
    await assert.rejects(mcp(author!.id, 'member', 'submit_for_review', { summary: '尝试自审', checker: '作者' }), /作者不能自审/);
    const delivery = (await mcp(author!.id, 'member', 'submit_for_review', {
      summary: '仅提交本轮修复。'.repeat(320),
      checker: '审查',
    })) as { assignmentId: AssignmentId; reviewRound: number; deliverySha: string };
    await assert.rejects(
      mcp(author!.id, 'member', 'review_verdict', {
        assignmentId: delivery.assignmentId,
        round: delivery.reviewRound,
        reviewedSha: delivery.deliverySha,
        verdict: 'approve',
      }),
      /禁止自审自批/,
    );
    const req = board(env, t2.taskId).find((e) => e.kind === 'review_request')!;
    assert.doesNotMatch(req.body, /asg_|assignment=|sha=|no-git-commit/);
    const mail = formatMailboxBatch(env.store, t2.taskId, [req.seq]).text;
    assert.match(mail, /assignmentId=asg_/);
    assert.match(mail, /完整提审见 #/);
    assert.ok((req.payload as { assignmentId: AssignmentId }).assignmentId && checker!.id);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    await env.cleanup();
  }
});
