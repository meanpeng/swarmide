import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createKernel } from '../src/kernel';
import { FlowAdapter, flush, hireSeats, makeFakeAdapters } from './helpers/flow';

test('orchestrator: workspace member inheritance, staffing -> two-round review escalation, & blind brainstorm', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-orch-'));
  const adapters = makeFakeAdapters();
  const k = await createKernel({ dbPath: ':memory:', startMcp: false, adapters });
  try {
    const t1 = await k.orchestrator.createTask({ title: 'T1', projectDir: dir, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'auto_edit' });
    const lead = t1.seats[0]!;
    const [dev, rev] = await hireSeats(k.orchestrator, t1.task.id, lead.id, [
      { handle: '开发', access: 'write', backend: 'codex', modelId: 'gpt-5' },
      { handle: '审查', access: 'read', backend: 'antigravity', modelId: 'gemini-3', checks: ['开发'] },
    ]);

    // New task in same workspace inherits approved members with independent seat IDs
    const t2 = await k.orchestrator.createTask({ title: 'T2', projectDir: dir, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'auto_edit' });
    assert.ok(t2.seats.some((s) => s.handle === '开发' && s.id !== dev!.id));

    // Two-round review escalation
    const asg = await k.orchestrator.handleMcpTool({ taskId: t1.task.id, seatId: lead.id, role: 'lead' }, 'assign', { seatHandle: '开发', brief: '实现核心逻辑' }) as { assignment: { id: string } };
    const b1 = [{ file: 'src/a.ts', line: 10, repro: 'npm test', why: 'bug 1' }];
    const s1 = await k.orchestrator.handleMcpTool({ taskId: t1.task.id, seatId: dev!.id, role: 'member' }, 'submit_for_review', { assignmentId: asg.assignment.id, summary: 'r1' }) as { deliverySha: string; reviewRound: number };
    const v1 = await k.orchestrator.handleMcpTool({ taskId: t1.task.id, seatId: rev!.id, role: 'member' }, 'review_verdict', { assignmentId: asg.assignment.id, round: s1.reviewRound, reviewedSha: s1.deliverySha, verdict: 'changes_requested', blockers: b1 }) as { state: string };
    assert.equal(v1.state, 'changes_requested');
    const s2 = await k.orchestrator.handleMcpTool({ taskId: t1.task.id, seatId: dev!.id, role: 'member' }, 'submit_for_review', { assignmentId: asg.assignment.id, summary: 'r2' }) as { deliverySha: string; reviewRound: number };
    const v2 = await k.orchestrator.handleMcpTool({ taskId: t1.task.id, seatId: rev!.id, role: 'member' }, 'review_verdict', { assignmentId: asg.assignment.id, round: s2.reviewRound, reviewedSha: s2.deliverySha, verdict: 'changes_requested', blockers: b1 }) as { state: string; escalated: boolean };
    assert.equal(v2.state, 'escalated');
    assert.equal(v2.escalated, true);

    // Blind read-only brainstorm: drafts hidden until all submit
    await k.orchestrator.handleMcpTool({ taskId: t1.task.id, seatId: lead.id, role: 'lead' }, 'start_brainstorm', { topic: '缓存选型', participants: ['开发', '审查'] });
    const d1 = await k.orchestrator.handleMcpTool({ taskId: t1.task.id, seatId: dev!.id, role: 'member' }, 'submit_brainstorm', { draft: '方案 A' }) as { status: string; remaining: number };
    assert.equal(d1.status, 'recorded');
    assert.equal(d1.remaining, 1);
    const d2 = await k.orchestrator.handleMcpTool({ taskId: t1.task.id, seatId: rev!.id, role: 'member' }, 'submit_brainstorm', { draft: '方案 B' }) as { status: string; remaining: number };
    assert.equal(d2.status, 'revealed');
  } finally { await k.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('orchestrator: concurrency limits (lead dedicated slot), quota_blocked without fallback & ping-pong circuit breaker', async () => {
  const adapters = makeFakeAdapters();
  const claude = adapters['claude-code'] as FlowAdapter;
  claude.autoFinish = false;
  const k = await createKernel({ dbPath: ':memory:', startMcp: false, adapters, orchestrator: { maxGlobalConcurrent: 1, maxPerBackendConcurrent: 1, pingpongLimit: 3 } });
  try {
    const snap = await k.orchestrator.createTask({ title: 'Limits', projectDir: null, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'auto_edit' });
    const taskId = snap.task.id, lead = snap.seats[0]!;
    const [m1, m2] = await hireSeats(k.orchestrator, taskId, lead.id, [
      { handle: '甲', access: 'read', backend: 'claude-code', modelId: 'sonnet' },
      { handle: '乙', access: 'read', backend: 'claude-code', modelId: 'sonnet' },
    ]);

    // Member occupies global=1 / perBackend=1; lead still gets its dedicated slot
    k.orchestrator.sendMessage({ taskId, text: '@甲 工作', mentions: [{ seatId: m1!.id, handle: '甲', start: 0, end: 2 }], focusSeatId: null, clientMessageId: 'l1' });
    await flush(30);
    assert.equal(k.store.getSeat(taskId, m1!.id)!.runtime, 'running');
    k.orchestrator.sendMessage({ taskId, text: '@乙 排队', mentions: [{ seatId: m2!.id, handle: '乙', start: 0, end: 2 }], focusSeatId: null, clientMessageId: 'l2' });
    await flush(30);
    assert.equal(k.store.getSeat(taskId, m2!.id)!.runtime, 'queued');
    k.orchestrator.sendMessage({ taskId, text: '主控并行', mentions: [], focusSeatId: null, clientMessageId: 'l3' });
    await flush(30);
    assert.equal(k.store.getSeat(taskId, lead.id)!.runtime, 'running');

    // Quota exhaustion blocks seat with gate (no cross-backend fallback)
    const m1Turn = claude.sent.find((s) => s.input.text.includes('工作'))!;
    claude.finish(m1Turn.handle, 'quota_exhausted');
    await flush(30);
    assert.equal(k.store.getSeat(taskId, m1!.id)!.runtime, 'quota_blocked');
    assert.ok(k.store.pendingGates(taskId, ['quota_blocked']).length >= 1);

    // Ping-pong circuit breaker pauses task at limit=3
    for (let i = 0; i < 3; i++) {
      await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'board_post', { text: `ping ${i}`, to: ['乙'] });
    }
    assert.equal(k.store.getTask(taskId)!.status, 'paused');
  } finally { await k.close(); }
});
