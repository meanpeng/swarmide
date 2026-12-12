import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { StoredTurnMessage as AgentMessagePayload } from '../src/util/turn-message';
import { createKernel } from '../src/kernel';
import {
  MAX_STEP_INPUT_BYTES,
  MAX_STEP_OUTPUT_BYTES,
  capToolInput,
  capToolText,
  sanitizeStepsForStorage,
} from '../src/orchestrator/turns/step-payload';
import { makeFakeAdapters } from './helpers/flow';
import { databaseForTest } from './helpers/kernel';

async function waitFor(pred: () => boolean, label: string, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`waitFor timeout: ${label}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

test('turn_end atomicity: DB failure inside turn finalization rolls back stats, delivery consumption, cursor, and final message with zero broadcasts', async () => {
  const adapters = makeFakeAdapters();
  adapters['claude-code'].autoFinish = false;
  const k = await createKernel({ dbPath: ':memory:', startMcp: false, adapters });
  try {
    const snap = await k.orchestrator.createTask({
      title: '回合原子测试',
      projectDir: null,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
      permission: 'auto_edit',
    });
    const taskId = snap.task.id;
    const lead = snap.seats[0]!;

    const sent = k.orchestrator.sendMessage({
      taskId,
      text: '执行任务',
      mentions: [],
      focusSeatId: null,
      clientMessageId: 'turn-atom-1',
    });
    assert.equal(sent.ok, true);
    await waitFor(() => adapters['claude-code'].sent.length === 1, 'lead turn started');
    const handle = adapters['claude-code'].sent[0]!.handle;
    adapters['claude-code'].text(handle, '最终回复内容');

    const broadcasted: string[] = [];
    const unsub = k.orchestrator.onEvent((name) => {
      if (name === 'board/appended' || name === 'seat/updated' || name === 'session/updated') broadcasted.push(name);
    });

    // Inject a failure on the seat runtime update inside finalizeTurnEndAtomic's single tx
    let injectedThrown = false;
    const origUpdateSeat = k.store.tasks.updateSeat.bind(k.store.tasks);
    k.store.tasks.updateSeat = ((tid, sid, patch) => {
      if (patch.runtime === 'idle') {
        injectedThrown = true;
        throw new Error('SIMULATED_TURN_END_TX_FAILURE');
      }
      return origUpdateSeat(tid, sid, patch);
    }) as typeof k.store.tasks.updateSeat;

    try {
      // Adapter Emitter catches listener throws internally, so verify via injectedThrown + full rollback assertions
      adapters['claude-code'].finish(handle, 'end_turn', {
        inputTokens: 100,
        outputTokens: 50,
        cachedInputTokens: 10,
        cacheWriteTokens: 0,
        reasoningTokens: null,
      });
      assert.equal(injectedThrown, true, 'simulated DB failure inside turn_end tx must fire');
    } finally {
      k.store.tasks.updateSeat = origUpdateSeat;
      unsub();
    }

    // Verify complete rollback: zero broadcasts, zero stats, delivery still 'delivered', no agent_message, lastReadSeq unchanged
    assert.deepEqual(broadcasted, [], 'no events may be emitted if the turn_end tx fails');
    const sessRow = databaseForTest(k.store)
      .db.prepare('SELECT input_tokens, output_tokens, turns FROM engine_sessions WHERE id = ?')
      .get(handle.sessionId) as { input_tokens: number; output_tokens: number; turns: number };
    assert.equal(sessRow.turns, 0, 'session turns must be rolled back');
    assert.equal(sessRow.output_tokens, 0, 'session output_tokens must be rolled back');
    assert.equal(k.store.board.deliveriesFor(taskId, lead.id, ['consumed']).length, 0, 'delivery consumption must be rolled back');
    assert.equal(k.store.board.deliveriesFor(taskId, lead.id, ['delivered']).length, 1, 'delivery must remain delivered');
    assert.equal(k.store.tasks.getSeat(taskId, lead.id)?.lastReadSeq, null, 'lastReadSeq must be rolled back');
    assert.equal(
      k.store.board.page(taskId, undefined, 20).filter((e) => e.kind === 'agent_message').length,
      0,
      'agent_message must be rolled back',
    );
  } finally {
    await k.close();
  }
});

test('step payload truncation: caps 50 KB tool input & output to <= 4 KiB while preserving metadata & small payloads', async () => {
  // Pure unit checks on 50 KB input & output
  const bigContent = 'A'.repeat(50 * 1024);
  const bigInput = { Path: 'src/large-file.ts', toolSummary: 'Write large file', Content: bigContent };
  const cappedInput = capToolInput(bigInput) as {
    truncated: boolean;
    originalBytes: number;
    meta?: Record<string, unknown>;
    preview: string;
  };
  assert.equal(cappedInput.truncated, true);
  assert.ok(cappedInput.originalBytes > 50 * 1024);
  assert.equal(cappedInput.meta?.Path, 'src/large-file.ts');
  assert.equal(cappedInput.meta?.toolSummary, 'Write large file');
  assert.ok(Buffer.byteLength(JSON.stringify(cappedInput), 'utf8') <= MAX_STEP_INPUT_BYTES);

  const bigOutput = 'B'.repeat(50 * 1024);
  const cappedOutput = capToolText(bigOutput)!;
  assert.ok(Buffer.byteLength(cappedOutput, 'utf8') <= MAX_STEP_OUTPUT_BYTES);
  assert.match(cappedOutput, /"truncated":true/);
  assert.match(cappedOutput, new RegExp(`"originalBytes":${50 * 1024}`));

  // Small payloads stay completely untouched
  const smallInput = { Path: 'src/small.ts', Content: 'ok' };
  assert.deepEqual(capToolInput(smallInput), smallInput);
  assert.equal(capToolText('small output'), 'small output');

  // End-to-end persistence through real turn_end -> board_events.payload_json
  const adapters = makeFakeAdapters();
  adapters['claude-code'].autoFinish = false;
  const k = await createKernel({ dbPath: ':memory:', startMcp: false, adapters });
  try {
    const snap = await k.orchestrator.createTask({
      title: '大载荷截断测试',
      projectDir: null,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
      permission: 'auto_edit',
    });
    k.orchestrator.sendMessage({
      taskId: snap.task.id,
      text: '写一个大文件',
      mentions: [],
      focusSeatId: null,
      clientMessageId: 'big-step-1',
    });
    await waitFor(() => adapters['claude-code'].sent.length === 1, 'turn started');
    const handle = adapters['claude-code'].sent[0]!.handle;
    adapters['claude-code'].emitEvent({
      type: 'tool_call',
      sessionId: handle.sessionId,
      backend: 'claude-code',
      turnId: null,
      at: Date.now(),
      toolCallId: 'tc_big_1',
      name: 'write_file',
      kind: 'edit',
      title: 'write_file src/huge.ts',
      status: 'in_progress',
      input: { Path: 'src/huge.ts', Content: 'X'.repeat(52_000) },
    });
    adapters['claude-code'].emitEvent({
      type: 'tool_update',
      sessionId: handle.sessionId,
      backend: 'claude-code',
      turnId: null,
      at: Date.now(),
      toolCallId: 'tc_big_1',
      status: 'completed',
      output: 'Y'.repeat(55_000),
    });
    adapters['claude-code'].text(handle, '已完成写入');
    adapters['claude-code'].finish(handle, 'end_turn');
    await waitFor(() => k.store.tasks.getSeat(snap.task.id, snap.task.leadSeatId)?.runtime === 'idle', 'turn idle');

    const row = databaseForTest(k.store)
      .db.prepare("SELECT payload_json FROM board_events WHERE task_id = ? AND kind = 'agent_message' ORDER BY seq DESC LIMIT 1")
      .get(snap.task.id) as { payload_json: string };
    assert.ok(
      Buffer.byteLength(row.payload_json, 'utf8') < 10_000,
      `persisted payload_json must be bounded, got ${row.payload_json.length} bytes`,
    );
    const payload = JSON.parse(row.payload_json) as AgentMessagePayload;
    const toolStep = payload.steps?.find((s) => s.kind === 'tool');
    assert.ok(toolStep && toolStep.kind === 'tool');
    assert.equal(toolStep.name, 'write_file');
    assert.equal(toolStep.status, 'completed');
    assert.equal((toolStep.input as { truncated?: boolean; meta?: { Path?: string } }).truncated, true);
    assert.equal((toolStep.input as { meta?: { Path?: string } }).meta?.Path, 'src/huge.ts');
    assert.ok(Buffer.byteLength(JSON.stringify(toolStep.input), 'utf8') <= MAX_STEP_INPUT_BYTES);
    assert.ok(Buffer.byteLength(toolStep.output ?? '', 'utf8') <= MAX_STEP_OUTPUT_BYTES);
    assert.match(toolStep.output ?? '', /"truncated":true/);
  } finally {
    await k.close();
  }
  assert.equal(sanitizeStepsForStorage([]).length, 0);
});
