import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createKernel } from '../src/kernel';
import { FlowAdapter, flush, hireSeats, makeFakeAdapters } from './helpers/flow';

test('v0.3: ask_user decision gate resolves idempotently, board_read strips steps, & non-git enforces single write seat', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-v03-'));
  const adapters = makeFakeAdapters();
  const k = await createKernel({ dbPath: ':memory:', startMcp: false, adapters });
  try {
    const snap = await k.orchestrator.createTask({ title: 'V03', projectDir: dir, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'auto_edit' });
    const taskId = snap.task.id, lead = snap.seats[0]!;

    // Non-git workspace: first write seat succeeds, second write seat fails provisioning (single-write lock)
    const [w1, w2] = await hireSeats(k.orchestrator, taskId, lead.id, [
      { handle: '写一', access: 'write', backend: 'codex', modelId: 'gpt-5' },
      { handle: '写二', access: 'write', backend: 'antigravity', modelId: 'gemini-3' },
    ]);
    assert.equal(w1!.lifecycle, 'active');
    assert.equal(w2!.lifecycle, 'failed_provisioning');

    // ask_user gate -> answerAskUser resolves and wakes asker; repeat answer is idempotent
    const asked = await k.orchestrator.handleMcpTool({ taskId, seatId: w1!.id, role: 'member' }, 'ask_user', { question: '用哪种格式？', options: ['JSON', 'YAML'] }) as { seq: number };
    assert.equal(k.store.pendingGates(taskId, ['ask_user']).length, 1);
    const ans1 = k.orchestrator.answerAskUser({ taskId, gateSeq: asked.seq as never, answer: 'JSON', selectedOption: 'JSON' });
    const ans2 = k.orchestrator.answerAskUser({ taskId, gateSeq: asked.seq as never, answer: 'JSON', selectedOption: 'JSON' });
    assert.equal(ans1.gateSeq, ans2.gateSeq);
    assert.equal(k.store.pendingGates(taskId, ['ask_user']).length, 0);

    // silent board_post creates zero deliveries & board_read strips agent steps by default
    const silent = await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'board_post', { text: '静默记录', silent: true }) as { seq: number; deliveredTo: string[] };
    assert.deepEqual(silent.deliveredTo, []);
    const read = await k.orchestrator.handleMcpTool({ taskId, seatId: w1!.id, role: 'member' }, 'board_read', { seqs: [silent.seq] }) as { events: Array<Record<string, unknown>> };
    assert.equal(read.events.length, 1);
    assert.equal('payload' in read.events[0]!, false);

    // 503 outage -> seat/retry requeues failed mail
    const claude = adapters['claude-code'] as FlowAdapter;
    let failOnce = true;
    claude.onSend = async () => { if (failOnce) { failOnce = false; throw new Error('503 Service Unavailable'); } };
    k.orchestrator.sendMessage({ taskId, text: '触发重试', mentions: [], focusSeatId: null, clientMessageId: 'r1' });
    await flush(30);
    assert.equal(k.store.getSeat(taskId, lead.id)!.runtime, 'failed');
    await k.orchestrator.retrySeat(taskId, lead.id);
    await flush(30);
    assert.equal(k.store.getSeat(taskId, lead.id)!.runtime, 'idle');
  } finally { await k.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
