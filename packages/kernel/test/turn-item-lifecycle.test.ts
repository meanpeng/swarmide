import type { StoredTurnMessage as AgentMessagePayload } from '../src/util/turn-message';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BoardEvent, BoardRecord, EventName, TurnMessagePayload, RpcEventFrame, RpcEvents, TurnItemEvent } from '@swarmide/shared';
import type { KernelEvents } from '../src/util/kernel-events';
import { createKernel } from '../src/kernel';
import { makeFakeAdapters } from './helpers/flow';

async function waitFor(pred: () => boolean, label: string, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`waitFor timeout: ${label}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

type CapturedEvent = { event: EventName; payload: KernelEvents[EventName] };

test('TurnStream emits deterministic started -> delta -> completed lifecycle without duplicate raw item engine/event', async () => {
  const adapters = makeFakeAdapters();
  adapters['claude-code'].autoFinish = false;
  const k = await createKernel({ dbPath: ':memory:', startMcp: false, adapters });
  const emitted: CapturedEvent[] = [];
  const unsub = k.orchestrator.onEvent((event, payload) => {
    emitted.push({ event, payload });
  });
  const boardPushes: BoardRecord[] = [];
  const connection = k.rpc.attach((frame) => {
    if (frame.kind === 'evt' && frame.event === 'board/appended') {
      boardPushes.push((frame as RpcEventFrame<'board/appended'>).payload.event);
    }
  });

  try {
    const snap = await k.orchestrator.createTask({
      title: 'Turn/Item 生命周期测试',
      projectDir: null,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
      permission: 'auto_edit',
    });
    const taskId = snap.task.id;
    const leadId = snap.task.leadSeatId;

    const sent = k.orchestrator.sendMessage({
      taskId,
      text: '执行分析',
      mentions: [],
      focusSeatId: null,
      clientMessageId: 'item-lc-1',
    });
    assert.equal(sent.ok, true);
    await waitFor(() => adapters['claude-code'].sent.length === 1, 'lead turn started');
    const handle = adapters['claude-code'].sent[0]!.handle;
    const turnId = adapters['claude-code'].sent[0]!.turnId;

    adapters['claude-code'].emitEvent({
      type: 'thought_delta',
      sessionId: handle.sessionId,
      backend: 'claude-code',
      turnId,
      messageId: null,
      text: '先查',
      at: 1001,
    });
    adapters['claude-code'].emitEvent({
      type: 'thought_delta',
      sessionId: handle.sessionId,
      backend: 'claude-code',
      turnId,
      messageId: null,
      text: '源码',
      at: 1002,
    });
    adapters['claude-code'].emitEvent({
      type: 'text_delta',
      sessionId: handle.sessionId,
      backend: 'claude-code',
      turnId,
      messageId: null,
      text: '开始读取',
      at: 1003,
    });
    adapters['claude-code'].emitEvent({
      type: 'tool_call',
      sessionId: handle.sessionId,
      backend: 'claude-code',
      turnId,
      at: 1004,
      toolCallId: 'tc_read_1',
      name: 'read_file',
      kind: 'read',
      title: 'read_file src/a.ts',
      input: { Path: 'src/a.ts' },
      status: 'in_progress',
    });
    adapters['claude-code'].emitEvent({
      type: 'tool_update',
      sessionId: handle.sessionId,
      backend: 'claude-code',
      turnId,
      at: 1005,
      toolCallId: 'tc_read_1',
      status: 'in_progress',
      outputDelta: 'line1\n',
    });
    adapters['claude-code'].emitEvent({
      type: 'tool_update',
      sessionId: handle.sessionId,
      backend: 'claude-code',
      turnId,
      at: 1006,
      toolCallId: 'tc_read_1',
      status: 'completed',
      output: 'line1\nline2',
    });
    adapters['claude-code'].emitEvent({
      type: 'text_delta',
      sessionId: handle.sessionId,
      backend: 'claude-code',
      turnId,
      messageId: null,
      text: '结论如下',
      at: 1007,
    });
    adapters['claude-code'].emitEvent({
      type: 'plan',
      sessionId: handle.sessionId,
      backend: 'claude-code',
      turnId,
      at: 1008,
      entries: [{ content: '1. 查源码', status: 'in_progress' }],
    });

    // ActiveTurnSnapshot carries stable kernelTurnId and itemIds, and no segmentSeqs
    const activeSnap = k.orchestrator.getTaskSnapshot(taskId).activeTurns ?? [];
    assert.equal(activeSnap.length, 1);
    const activeTurn = activeSnap[0]!;
    assert.ok(activeTurn.kernelTurnId && activeTurn.kernelTurnId.startsWith('kt_'));
    assert.equal('segmentSeqs' in activeTurn, false, 'segmentSeqs must be removed from ActiveTurnSnapshot');
    const kt = activeTurn.kernelTurnId;
    assert.deepEqual(
      activeTurn.steps.map((s) => `${s.kind}:${s.itemId}`),
      [`thought:${kt}:1`, `text:${kt}:2`, `tool:${kt}:3`, `text:${kt}:4`],
    );

    adapters['claude-code'].finish(handle, 'end_turn');
    await waitFor(() => k.store.tasks.getSeat(taskId, leadId)?.runtime === 'idle', 'lead idle');

    // Verify exact turn/item sequence
    const itemEvents = emitted
      .filter((e): e is { event: 'turn/item'; payload: TurnItemEvent } => e.event === 'turn/item')
      .map((e) => e.payload);

    assert.deepEqual(
      itemEvents.map((e) => `${e.itemId}:${e.itemKind}:${e.phase}${e.delta !== undefined ? `:${e.delta}` : ''}`),
      [
        `${kt}:1:thought:started`,
        `${kt}:1:thought:delta:先查`,
        `${kt}:1:thought:delta:源码`,
        `${kt}:1:thought:completed`,
        `${kt}:2:text:started`,
        `${kt}:2:text:delta:开始读取`,
        `${kt}:2:text:completed`,
        `${kt}:3:tool:started`,
        `${kt}:3:tool:delta:line1\n`,
        `${kt}:3:tool:completed`,
        `${kt}:4:text:started`,
        `${kt}:4:text:delta:结论如下`,
        `${kt}:4:text:completed`,
      ],
    );

    // Completed event for last open item MUST arrive strictly before engine/event(turn_end)
    const lastCompletedIdx = emitted.findIndex(
      (e) =>
        e.event === 'turn/item' && (e.payload as TurnItemEvent).itemId === `${kt}:4` && (e.payload as TurnItemEvent).phase === 'completed',
    );
    const turnEndIdx = emitted.findIndex(
      (e) => e.event === 'engine/event' && (e.payload as RpcEvents['engine/event']).event.type === 'turn_end',
    );
    assert.ok(lastCompletedIdx >= 0 && turnEndIdx > lastCompletedIdx, 'last open item must complete before engine/event(turn_end)');

    // Raw item NormEvents must NOT be double-emitted on engine/event; meta events stay on engine/event
    const engineTypes = emitted
      .filter((e): e is { event: 'engine/event'; payload: RpcEvents['engine/event'] } => e.event === 'engine/event')
      .map((e) => e.payload.event.type);
    assert.ok(engineTypes.includes('turn_started'));
    assert.ok(engineTypes.includes('turn_end'));
    for (const forbidden of ['thought_delta', 'text_delta', 'message', 'tool_call', 'tool_update', 'plan']) {
      assert.equal(engineTypes.includes(forbidden as never), false, `engine/event must not duplicate ${forbidden}`);
    }
    const planEvents = emitted.filter(
      (e): e is { event: 'seatPlan/updated'; payload: RpcEvents['seatPlan/updated'] } => e.event === 'seatPlan/updated',
    );
    assert.equal(planEvents.length, 1);
    assert.equal(planEvents[0]!.payload.plan?.steps[0]?.title, '1. 查源码');

    // Final persisted agent_message has stable itemIds and flushedItemIds
    const finalMsg = k.store.board.page(taskId, undefined, 20).find((e) => e.kind === 'agent_message');
    assert.ok(finalMsg);
    const payload = finalMsg.payload as AgentMessagePayload;
    assert.deepEqual(payload.flushedItemIds, [`${kt}:1`, `${kt}:2`, `${kt}:3`, `${kt}:4`]);
    assert.deepEqual(
      payload.steps?.map((s) => s.itemId),
      [`${kt}:1`, `${kt}:2`, `${kt}:3`, `${kt}:4`],
    );

    const page = await k.rpc.call('board/page', { taskId, limit: 20 });
    assert.deepEqual(await k.rpc.call('board/page', { taskId, limit: 20 }), page);
    assert.deepEqual(k.store.board.getEvent(taskId, finalMsg.seq)?.payload, payload);
    const projected = page.find((event) => event.seq === finalMsg.seq);
    assert.ok(projected?.payload && typeof projected.payload === 'object');
    assert.deepEqual(
      projected,
      boardPushes.find((event) => event.seq === finalMsg.seq),
    );
    assert.equal('steps' in projected.payload, false);
    assert.ok('hasSteps' in projected.payload && projected.payload.hasSteps);
    const { steps } = await k.rpc.call('turn/steps', { taskId, kernelTurnId: kt });
    assert.deepEqual(
      steps,
      payload.steps?.map((step) => ({ ...step, boardSeq: finalMsg.seq })),
    );
  } finally {
    connection.detach();
    unsub();
    await k.close();
  }
});

test('mid-turn flushSegment auto-closes open prose, outputs exact flushedItemIds, and keeps running tools live', async () => {
  const adapters = makeFakeAdapters();
  adapters['claude-code'].autoFinish = false;
  const k = await createKernel({ dbPath: ':memory:', startMcp: false, adapters });
  const emitted: CapturedEvent[] = [];
  const unsub = k.orchestrator.onEvent((event, payload) => {
    emitted.push({ event, payload });
  });

  try {
    const snap = await k.orchestrator.createTask({
      title: '分段刷盘测试',
      projectDir: null,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
      permission: 'auto_edit',
    });
    const taskId = snap.task.id;
    const leadId = snap.task.leadSeatId;

    k.orchestrator.sendMessage({
      taskId,
      text: '边跑工具边同步',
      mentions: [],
      focusSeatId: null,
      clientMessageId: 'flush-seg-1',
    });
    await waitFor(() => adapters['claude-code'].sent.length === 1, 'lead turn started');
    const handle = adapters['claude-code'].sent[0]!.handle;
    const turnId = adapters['claude-code'].sent[0]!.turnId;

    // Open tool (stays running across flush), completed tool, and open prose text
    adapters['claude-code'].emitEvent({
      type: 'tool_call',
      sessionId: handle.sessionId,
      backend: 'claude-code',
      turnId,
      at: 2001,
      toolCallId: 'tc_open',
      name: 'run_command',
      kind: 'execute',
      title: 'npm test',
      input: { cmd: 'npm test' },
      status: 'in_progress',
    });
    adapters['claude-code'].emitEvent({
      type: 'tool_call',
      sessionId: handle.sessionId,
      backend: 'claude-code',
      turnId,
      at: 2002,
      toolCallId: 'tc_done',
      name: 'read_file',
      kind: 'read',
      title: 'read_file a.ts',
      input: { Path: 'a.ts' },
      status: 'completed',
    });
    adapters['claude-code'].emitEvent({
      type: 'text_delta',
      sessionId: handle.sessionId,
      backend: 'claude-code',
      turnId,
      messageId: null,
      text: '先汇报一段进展',
      at: 2003,
    });

    const kt = k.orchestrator.getTaskSnapshot(taskId).activeTurns![0]!.kernelTurnId!;
    const idxBeforeFlush = emitted.length;

    // Trigger mid-turn flushSegment via MCP board_post
    await k.orchestrator.handleMcpTool({ taskId, seatId: leadId, role: 'lead' }, 'board_post', { silent: true, text: '进度日志' });

    const flushSlice = emitted.slice(idxBeforeFlush);
    const proseCompletedIdx = flushSlice.findIndex(
      (e) =>
        e.event === 'turn/item' && (e.payload as TurnItemEvent).itemId === `${kt}:3` && (e.payload as TurnItemEvent).phase === 'completed',
    );
    const segAppendedIdx = flushSlice.findIndex(
      (e) =>
        e.event === 'board/appended' &&
        (e.payload as { event: BoardRecord }).event.kind === 'agent_message' &&
        ((e.payload as { event: BoardRecord }).event.payload as AgentMessagePayload | null)?.segment === true,
    );
    assert.ok(proseCompletedIdx >= 0 && segAppendedIdx > proseCompletedIdx, 'open prose must emit completed before segment board/appended');

    // Open tool must NOT have completed yet and must stay in activeTurns
    assert.equal(
      flushSlice.some(
        (e) =>
          e.event === 'turn/item' &&
          (e.payload as TurnItemEvent).itemId === `${kt}:1` &&
          (e.payload as TurnItemEvent).phase === 'completed',
      ),
      false,
    );
    const segEvent = (flushSlice[segAppendedIdx]!.payload as { event: BoardRecord }).event;
    const segPayload = segEvent.payload as AgentMessagePayload;
    assert.deepEqual(segPayload.flushedItemIds, [`${kt}:2`, `${kt}:3`]);
    assert.deepEqual(
      segPayload.steps?.map((s) => s.itemId),
      [`${kt}:2`, `${kt}:3`],
    );

    const afterFlushSteps = k.orchestrator.getTaskSnapshot(taskId).activeTurns![0]!.steps;
    assert.deepEqual(
      afterFlushSteps.map((s) => `${s.kind}:${s.itemId}`),
      [`tool:${kt}:1`],
    );

    // Now finish the open tool and emit a new text item
    adapters['claude-code'].emitEvent({
      type: 'tool_update',
      sessionId: handle.sessionId,
      backend: 'claude-code',
      turnId,
      at: 2010,
      toolCallId: 'tc_open',
      status: 'completed',
      output: 'all tests passed',
    });
    adapters['claude-code'].emitEvent({
      type: 'text_delta',
      sessionId: handle.sessionId,
      backend: 'claude-code',
      turnId,
      messageId: null,
      text: '先汇报一段进展',
      at: 2011,
    });
    adapters['claude-code'].finish(handle, 'end_turn');
    await waitFor(() => k.store.tasks.getSeat(taskId, leadId)?.runtime === 'idle', 'lead idle');

    // Second identical text paragraph gets a brand-new itemId (`${kt}:4`), never colliding with `${kt}:3`
    const finalMsg = k.store.board
      .page(taskId, undefined, 20)
      .filter((e) => e.kind === 'agent_message')
      .at(-1)!;
    const finalPayload = finalMsg.payload as AgentMessagePayload;
    assert.equal(finalPayload.segment, undefined);
    assert.deepEqual(finalPayload.flushedItemIds, [`${kt}:1`, `${kt}:4`]);
    assert.deepEqual(
      finalPayload.steps?.map((s) => s.itemId),
      [`${kt}:1`, `${kt}:4`],
    );
  } finally {
    unsub();
    await k.close();
  }
});

test('interrupt, disconnect (session_closed), and session reset cleanly emit completed for every open item exactly once', async () => {
  const adapters = makeFakeAdapters();
  adapters['claude-code'].autoFinish = false;
  const k = await createKernel({ dbPath: ':memory:', startMcp: false, adapters });
  const emitted: CapturedEvent[] = [];
  const unsub = k.orchestrator.onEvent((event, payload) => {
    emitted.push({ event, payload });
  });

  try {
    const snap = await k.orchestrator.createTask({
      title: '异常收尾测试',
      projectDir: null,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
      permission: 'auto_edit',
    });
    const taskId = snap.task.id;
    const leadId = snap.task.leadSeatId;

    // Case 1: turn_end(interrupted) closes open tool (as unconfirmed) and open prose exactly once
    k.orchestrator.sendMessage({ taskId, text: '第一轮中断', mentions: [], focusSeatId: null, clientMessageId: 'end-case-1' });
    await waitFor(() => adapters['claude-code'].sent.length === 1, 'turn 1 sent');
    const h1 = adapters['claude-code'].sent[0]!.handle;
    const t1 = adapters['claude-code'].sent[0]!.turnId;
    adapters['claude-code'].emitEvent({
      type: 'tool_call',
      sessionId: h1.sessionId,
      backend: 'claude-code',
      turnId: t1,
      at: 3001,
      toolCallId: 'tc_int',
      name: 'run_command',
      kind: 'execute',
      title: 'sleep 10',
      input: {},
      status: 'in_progress',
    });
    adapters['claude-code'].emitEvent({
      type: 'text_delta',
      sessionId: h1.sessionId,
      backend: 'claude-code',
      turnId: t1,
      messageId: null,
      text: '中断前输出',
      at: 3002,
    });
    const kt1 = k.orchestrator.getTaskSnapshot(taskId).activeTurns![0]!.kernelTurnId!;
    adapters['claude-code'].finish(h1, 'interrupted');
    await waitFor(() => k.store.tasks.getSeat(taskId, leadId)?.runtime === 'idle', 'turn 1 idle');

    const t1Completed = emitted
      .filter(
        (e): e is { event: 'turn/item'; payload: TurnItemEvent } =>
          e.event === 'turn/item' &&
          (e.payload as TurnItemEvent).kernelTurnId === kt1 &&
          (e.payload as TurnItemEvent).phase === 'completed',
      )
      .map((e) => e.payload);
    assert.deepEqual(t1Completed.map((e) => e.itemId).sort(), [`${kt1}:1`, `${kt1}:2`]);
    const toolDone1 = t1Completed.find((e) => e.itemId === `${kt1}:1`)!;
    assert.equal(toolDone1.step?.kind === 'tool' ? toolDone1.step.status : null, 'unconfirmed');

    // Case 2: unexpected session_closed (disconnect) without turn_end closes open items before engine/event(session_closed)
    k.orchestrator.sendMessage({ taskId, text: '第二轮断线', mentions: [], focusSeatId: null, clientMessageId: 'end-case-2' });
    await waitFor(() => adapters['claude-code'].sent.length === 2, 'turn 2 sent');
    const h2 = adapters['claude-code'].sent[1]!.handle;
    const t2 = adapters['claude-code'].sent[1]!.turnId;
    adapters['claude-code'].emitEvent({
      type: 'tool_call',
      sessionId: h2.sessionId,
      backend: 'claude-code',
      turnId: t2,
      at: 4001,
      toolCallId: 'tc_drop',
      name: 'read_file',
      kind: 'read',
      title: 'read_file b.ts',
      input: {},
      status: 'in_progress',
    });
    adapters['claude-code'].emitEvent({
      type: 'thought_delta',
      sessionId: h2.sessionId,
      backend: 'claude-code',
      turnId: t2,
      messageId: null,
      text: '断线前思考',
      at: 4002,
    });
    const kt2 = k.orchestrator.getTaskSnapshot(taskId).activeTurns![0]!.kernelTurnId!;
    const beforeDropIdx = emitted.length;
    adapters['claude-code'].emitEvent({
      type: 'session_closed',
      sessionId: h2.sessionId,
      backend: 'claude-code',
      turnId: null,
      exitCode: 1,
      signal: 'SIGKILL',
      at: 4003,
    });

    const dropSlice = emitted.slice(beforeDropIdx);
    const closedEvIdx = dropSlice.findIndex(
      (e) => e.event === 'engine/event' && (e.payload as RpcEvents['engine/event']).event.type === 'session_closed',
    );
    const dropCompleted = dropSlice
      .slice(0, closedEvIdx)
      .filter(
        (e): e is { event: 'turn/item'; payload: TurnItemEvent } =>
          e.event === 'turn/item' &&
          (e.payload as TurnItemEvent).kernelTurnId === kt2 &&
          (e.payload as TurnItemEvent).phase === 'completed',
      )
      .map((e) => e.payload.itemId)
      .sort();
    assert.ok(closedEvIdx > 0);
    assert.deepEqual(dropCompleted, [`${kt2}:1`, `${kt2}:2`]);
    await waitFor(() => k.store.tasks.getSeat(taskId, leadId)?.runtime === 'failed', 'disconnected turn ends');
    assert.equal(k.orchestrator.getTaskSnapshot(taskId).activeTurns?.length, 0);
    assert.equal(k.store.board.deliveriesFor(taskId, leadId, ['unknown_outcome']).length, 1);
    assert.equal(k.store.runtime.getSession(h2.sessionId)?.state, 'crashed');

    // Case 3: explicit session reset mid-turn closes open items via releaseForSession without duplicate completions
    await k.orchestrator.resetSeatSession(taskId, leadId);
    const kt2CompletedTotal = emitted.filter(
      (e) =>
        e.event === 'turn/item' && (e.payload as TurnItemEvent).kernelTurnId === kt2 && (e.payload as TurnItemEvent).phase === 'completed',
    );
    assert.equal(kt2CompletedTotal.length, 2, 'must not emit duplicate completed events on subsequent reset');

    k.orchestrator.sendMessage({ taskId, text: '第三轮重置打断', mentions: [], focusSeatId: null, clientMessageId: 'end-case-3' });
    await waitFor(() => adapters['claude-code'].sent.length === 3, 'turn 3 sent');
    const h3 = adapters['claude-code'].sent[2]!.handle;
    const t3 = adapters['claude-code'].sent[2]!.turnId;
    adapters['claude-code'].emitEvent({
      type: 'text_delta',
      sessionId: h3.sessionId,
      backend: 'claude-code',
      turnId: t3,
      messageId: null,
      text: '重置前输出',
      at: 5001,
    });
    const kt3 = k.orchestrator.getTaskSnapshot(taskId).activeTurns![0]!.kernelTurnId!;
    await k.orchestrator.resetSeatSession(taskId, leadId);
    const kt3Completed = emitted
      .filter(
        (e): e is { event: 'turn/item'; payload: TurnItemEvent } =>
          e.event === 'turn/item' &&
          (e.payload as TurnItemEvent).kernelTurnId === kt3 &&
          (e.payload as TurnItemEvent).phase === 'completed',
      )
      .map((e) => e.payload.itemId);
    assert.deepEqual(kt3Completed, [`${kt3}:1`]);
  } finally {
    unsub();
    await k.close();
  }
});

test('cross-turn orphan tool_update and stale turn_end on reused session never pollute or close the next turn (Codex interrupt-orphan shape)', async () => {
  const adapters = makeFakeAdapters();
  adapters.codex.autoFinish = false;
  const k = await createKernel({ dbPath: ':memory:', startMcp: false, adapters });
  const emitted: CapturedEvent[] = [];
  const unsub = k.orchestrator.onEvent((event, payload) => {
    emitted.push({ event, payload });
  });

  try {
    const snap = await k.orchestrator.createTask({
      title: '跨轮迟到孤儿事件隔离测试',
      projectDir: null,
      lead: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'low' },
      permission: 'auto_edit',
    });
    const taskId = snap.task.id;
    const leadId = snap.task.leadSeatId;

    // Turn 1 starts a long shell command
    k.orchestrator.sendMessage({ taskId, text: '执行长命令', mentions: [], focusSeatId: null, clientMessageId: 'orphan-1' });
    await waitFor(() => adapters.codex.sent.length === 1, 'turn 1 sent');
    const h1 = adapters.codex.sent[0]!.handle;
    const t1 = adapters.codex.sent[0]!.turnId;
    adapters.codex.emitEvent({
      type: 'tool_call',
      sessionId: h1.sessionId,
      backend: 'codex',
      turnId: t1,
      at: 6001,
      toolCallId: 'exec-orphan-1',
      name: 'shell',
      kind: 'execute',
      title: 'sleep 20',
      input: { command: 'sleep 20' },
      status: 'in_progress',
    });

    // Queue message 2 before interrupt so Turn 2 immediately starts on the SAME sessionId after Turn 1's turn_end
    const queued = k.orchestrator.sendMessage({
      taskId,
      text: '第二轮新任务',
      mentions: [],
      focusSeatId: null,
      followUpMode: 'queue',
      clientMessageId: 'orphan-2',
    });
    assert.equal(queued.ok, true);

    // Codex emits turn_end(interrupted) BEFORE the orphaned commandExecution item/completed arrives
    adapters.codex.finish(h1, 'interrupted');
    await waitFor(() => adapters.codex.sent.length === 2, 'turn 2 started on same session');
    const h2 = adapters.codex.sent[1]!.handle;
    const t2 = adapters.codex.sent[1]!.turnId;
    assert.equal(h2.sessionId, h1.sessionId, 'turn 2 must reuse the same sessionId');
    assert.notEqual(t2, t1);

    const kt2 = k.orchestrator.getTaskSnapshot(taskId).activeTurns![0]!.kernelTurnId!;
    const beforeOrphanIdx = emitted.length;

    // Late orphan commandExecution completion + duplicate stale turn_end from Turn 1 arrive during Turn 2
    adapters.codex.emitEvent({
      type: 'tool_update',
      sessionId: h1.sessionId,
      backend: 'codex',
      turnId: t1,
      at: 6050,
      toolCallId: 'exec-orphan-1',
      status: 'completed',
      output: 'late orphan output',
    });
    adapters.codex.emitEvent({
      type: 'turn_end',
      sessionId: h1.sessionId,
      backend: 'codex',
      turnId: t1,
      stopReason: 'interrupted',
      totals: null,
      durationMs: 10,
      at: 6051,
    });

    // Turn 2 must be completely untouched: zero turn/item, zero engine/event(turn_end), still running with empty steps
    const orphanSlice = emitted.slice(beforeOrphanIdx);
    assert.equal(
      orphanSlice.some((e) => e.event === 'turn/item'),
      false,
      'orphan tool_update must not emit turn/item for turn 2',
    );
    assert.equal(
      orphanSlice.some((e) => e.event === 'engine/event' && (e.payload as RpcEvents['engine/event']).event.type === 'turn_end'),
      false,
      'stale turn_end from turn 1 must not emit engine/event(turn_end) during turn 2',
    );
    const active2 = k.orchestrator.getTaskSnapshot(taskId).activeTurns ?? [];
    assert.equal(active2.length, 1);
    assert.equal(active2[0]!.kernelTurnId, kt2);
    assert.deepEqual(active2[0]!.steps, []);

    // Turn 2 proceeds and finishes cleanly with only its own content
    adapters.codex.emitEvent({
      type: 'text_delta',
      sessionId: h2.sessionId,
      backend: 'codex',
      turnId: t2,
      messageId: 'm-t2',
      text: '第二轮独立回复',
      at: 6060,
    });
    adapters.codex.finish(h2, 'end_turn');
    await waitFor(() => k.store.tasks.getSeat(taskId, leadId)?.runtime === 'idle', 'turn 2 idle');

    const msgs = k.store.board.page(taskId, undefined, 20).filter((e) => e.kind === 'agent_message');
    const final2 = msgs.at(-1)!;
    const payload2 = final2.payload as AgentMessagePayload;
    assert.equal(final2.body, '第二轮独立回复');
    assert.deepEqual(
      payload2.steps?.map((s) => `${s.kind}:${s.itemId}`),
      [`text:${kt2}:1`],
    );
  } finally {
    unsub();
    await k.close();
  }
});

test('mid-turn steer flushSegment deduplicates trailing full-text message for same messageId while preserving genuine repeated paragraphs', async () => {
  const adapters = makeFakeAdapters();
  adapters['claude-code'].autoFinish = false;
  const k = await createKernel({ dbPath: ':memory:', startMcp: false, adapters });
  const emitted: CapturedEvent[] = [];
  const unsub = k.orchestrator.onEvent((event, payload) => {
    emitted.push({ event, payload });
  });

  try {
    const snap = await k.orchestrator.createTask({
      title: '切段后全文去重与真实重复段测试',
      projectDir: null,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
      permission: 'auto_edit',
    });
    const taskId = snap.task.id;
    const leadId = snap.task.leadSeatId;

    // Turn 1: stream text_delta(msg_1) -> native steer triggers flushSegment -> trailing message(msg_1) must NOT duplicate
    k.orchestrator.sendMessage({ taskId, text: '开始流式回复', mentions: [], focusSeatId: null, clientMessageId: 'dedupe-1' });
    await waitFor(() => adapters['claude-code'].sent.length === 1, 'turn 1 sent');
    const h1 = adapters['claude-code'].sent[0]!.handle;
    const t1 = adapters['claude-code'].sent[0]!.turnId;

    adapters['claude-code'].emitEvent({
      type: 'text_delta',
      sessionId: h1.sessionId,
      backend: 'claude-code',
      turnId: t1,
      messageId: 'msg_1',
      text: '正在检查配置。',
      at: 7001,
    });
    const steerRes = k.orchestrator.sendMessage({
      taskId,
      text: '顺便看下日志',
      mentions: [],
      focusSeatId: null,
      followUpMode: 'steer',
      clientMessageId: 'dedupe-steer-1',
    });
    assert.equal(steerRes.ok, true);
    // Wait until native steer completes and flushSegment persisted the segment
    await waitFor(
      () =>
        k.store.board
          .page(taskId, undefined, 20)
          .some((e) => e.kind === 'agent_message' && (e.payload as AgentMessagePayload | null)?.segment === true),
      'segment flushed by native steer',
    );
    const idxAfterFlush = emitted.length;

    // Adapter now delivers the trailing full-text `message` for the same native `msg_1`
    adapters['claude-code'].emitEvent({
      type: 'message',
      sessionId: h1.sessionId,
      backend: 'claude-code',
      turnId: t1,
      messageId: 'msg_1',
      text: '正在检查配置。',
      at: 7010,
    });
    assert.equal(
      emitted.slice(idxAfterFlush).some((e) => e.event === 'turn/item'),
      false,
      'trailing message for already-streamed messageId must not emit a new turn/item after flushSegment',
    );

    adapters['claude-code'].finish(h1, 'end_turn');
    await waitFor(() => k.store.tasks.getSeat(taskId, leadId)?.runtime === 'idle', 'turn 1 idle');

    const turn1Msgs = k.store.board.page(taskId, undefined, 20).filter((e) => e.kind === 'agent_message');
    const turn1ContentMsgs = turn1Msgs.filter(
      (e) => e.body.trim().length > 0 || ((e.payload as AgentMessagePayload | null)?.steps?.length ?? 0) > 0,
    );
    assert.equal(turn1ContentMsgs.length, 1, 'must persist only the flushed segment, with zero duplicated text or steps in final');
    assert.equal(turn1ContentMsgs[0]!.body, '正在检查配置。');
    assert.equal((turn1ContentMsgs[0]!.payload as AgentMessagePayload).segment, true);

    // Turn 2 (counter-example): genuine repeated paragraph in a NEW messageId after flushSegment MUST be preserved
    k.orchestrator.sendMessage({ taskId, text: '测试真实重复段', mentions: [], focusSeatId: null, clientMessageId: 'dedupe-2' });
    await waitFor(() => adapters['claude-code'].sent.length === 2, 'turn 2 sent');
    const h2 = adapters['claude-code'].sent[1]!.handle;
    const t2 = adapters['claude-code'].sent[1]!.turnId;
    const kt2 = k.orchestrator.getTaskSnapshot(taskId).activeTurns![0]!.kernelTurnId!;

    adapters['claude-code'].emitEvent({
      type: 'text_delta',
      sessionId: h2.sessionId,
      backend: 'claude-code',
      turnId: t2,
      messageId: 'msg_a',
      text: '确认收到。',
      at: 7101,
    });
    await k.orchestrator.handleMcpTool({ taskId, seatId: leadId, role: 'lead' }, 'board_post', { silent: true, text: '同步1' });
    // Trailing full-text for msg_a is deduplicated
    adapters['claude-code'].emitEvent({
      type: 'message',
      sessionId: h2.sessionId,
      backend: 'claude-code',
      turnId: t2,
      messageId: 'msg_a',
      text: '确认收到。',
      at: 7102,
    });
    // Brand-new message msg_b with identical text IS preserved
    adapters['claude-code'].emitEvent({
      type: 'text_delta',
      sessionId: h2.sessionId,
      backend: 'claude-code',
      turnId: t2,
      messageId: 'msg_b',
      text: '确认收到。',
      at: 7103,
    });
    adapters['claude-code'].emitEvent({
      type: 'message',
      sessionId: h2.sessionId,
      backend: 'claude-code',
      turnId: t2,
      messageId: 'msg_b',
      text: '确认收到。',
      at: 7104,
    });
    adapters['claude-code'].finish(h2, 'end_turn');
    await waitFor(() => k.store.tasks.getSeat(taskId, leadId)?.runtime === 'idle', 'turn 2 idle');

    const turn2Msgs = k.store.board
      .page(taskId, undefined, 30)
      .filter((e) => e.kind === 'agent_message' && e.turnId === t2 && ((e.payload as AgentMessagePayload | null)?.steps?.length ?? 0) > 0);
    assert.equal(turn2Msgs.length, 2, 'segment(msg_a) and final(msg_b) must both persist');
    assert.equal(turn2Msgs[0]!.body, '确认收到。');
    assert.equal(turn2Msgs[1]!.body, '确认收到。');
    assert.deepEqual((turn2Msgs[0]!.payload as AgentMessagePayload).flushedItemIds, [`${kt2}:1`]);
    assert.deepEqual((turn2Msgs[1]!.payload as AgentMessagePayload).flushedItemIds, [`${kt2}:2`]);
  } finally {
    unsub();
    await k.close();
  }
});

test('terminal tool item is frozen across live turn/item, snapshot, flushSegment, and persisted board_events (Claude autodeny denied -> failed sequence)', async () => {
  const adapters = makeFakeAdapters();
  adapters['claude-code'].autoFinish = false;
  const k = await createKernel({ dbPath: ':memory:', startMcp: false, adapters });
  const emitted: CapturedEvent[] = [];
  const unsub = k.orchestrator.onEvent((event, payload) => {
    emitted.push({ event, payload });
  });

  try {
    const snap = await k.orchestrator.createTask({
      title: '工具终态一致性测试',
      projectDir: null,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
      permission: 'auto_edit',
    });
    const taskId = snap.task.id;
    const leadId = snap.task.leadSeatId;

    k.orchestrator.sendMessage({ taskId, text: '写文件被拒', mentions: [], focusSeatId: null, clientMessageId: 'term-tool-1' });
    await waitFor(() => adapters['claude-code'].sent.length === 1, 'turn 1 sent');
    const h = adapters['claude-code'].sent[0]!.handle;
    const t = adapters['claude-code'].sent[0]!.turnId;
    const kt = k.orchestrator.getTaskSnapshot(taskId).activeTurns![0]!.kernelTurnId!;

    const denyMsg = "Claude requested permissions to write to /tmp/allowed.txt, but you haven't granted it yet.";
    // Exact Claude autodeny sequence: tool_call(pending) -> permission_denied(denied) -> tool_result(failed)
    adapters['claude-code'].emitEvent({
      type: 'tool_call',
      sessionId: h.sessionId,
      backend: 'claude-code',
      turnId: t,
      at: 8001,
      toolCallId: 'toolu_autodeny_1',
      name: 'Write',
      kind: 'edit',
      title: 'Write allowed.txt',
      input: { file_path: '/tmp/allowed.txt', content: 'yes\n' },
      status: 'pending',
    });
    adapters['claude-code'].emitEvent({
      type: 'tool_update',
      sessionId: h.sessionId,
      backend: 'claude-code',
      turnId: t,
      at: 8002,
      toolCallId: 'toolu_autodeny_1',
      status: 'denied',
      error: denyMsg,
    });
    adapters['claude-code'].emitEvent({
      type: 'tool_update',
      sessionId: h.sessionId,
      backend: 'claude-code',
      turnId: t,
      at: 8003,
      toolCallId: 'toolu_autodeny_1',
      status: 'failed',
      error: 'overwritten error diagnostic',
    });

    const toolEvents = emitted
      .filter(
        (e): e is { event: 'turn/item'; payload: TurnItemEvent } =>
          e.event === 'turn/item' && (e.payload as TurnItemEvent).itemId === `${kt}:1`,
      )
      .map((e) => e.payload);
    assert.deepEqual(
      toolEvents.map((e) => e.phase),
      ['started', 'completed'],
    );
    assert.deepEqual(
      toolEvents.map((e) => e.seq),
      [1, 2],
    );
    const liveFinalStep = toolEvents[1]!.step!;
    assert.equal(liveFinalStep.kind, 'tool');
    assert.equal(liveFinalStep.status, 'denied');
    assert.equal(liveFinalStep.error, denyMsg);

    // Snapshot MUST match live step identically
    const snapStep = k.orchestrator.getTaskSnapshot(taskId).activeTurns![0]!.steps[0]!;
    assert.deepEqual(snapStep, liveFinalStep);

    // Finish turn and verify persisted board_events matches live & snapshot identically
    adapters['claude-code'].finish(h, 'end_turn');
    await waitFor(() => k.store.tasks.getSeat(taskId, leadId)?.runtime === 'idle', 'turn 1 idle');
    const persistedMsg = k.store.board.page(taskId, undefined, 20).find((e) => e.kind === 'agent_message')!;
    const persistedStep = (persistedMsg.payload as AgentMessagePayload).steps![0]!;
    assert.deepEqual(persistedStep, liveFinalStep);

    // Also verify when flushSegment flushes the first terminal state before the second tool_update arrives
    k.orchestrator.sendMessage({ taskId, text: '写文件被拒并中途刷段', mentions: [], focusSeatId: null, clientMessageId: 'term-tool-2' });
    await waitFor(() => adapters['claude-code'].sent.length === 2, 'turn 2 sent');
    const h2 = adapters['claude-code'].sent[1]!.handle;
    const t2 = adapters['claude-code'].sent[1]!.turnId;
    const kt2 = k.orchestrator.getTaskSnapshot(taskId).activeTurns![0]!.kernelTurnId!;
    adapters['claude-code'].emitEvent({
      type: 'tool_call',
      sessionId: h2.sessionId,
      backend: 'claude-code',
      turnId: t2,
      at: 8101,
      toolCallId: 'toolu_autodeny_2',
      name: 'Write',
      kind: 'edit',
      title: 'Write allowed2.txt',
      input: { file_path: '/tmp/allowed2.txt', content: 'yes\n' },
      status: 'pending',
    });
    adapters['claude-code'].emitEvent({
      type: 'tool_update',
      sessionId: h2.sessionId,
      backend: 'claude-code',
      turnId: t2,
      at: 8102,
      toolCallId: 'toolu_autodeny_2',
      status: 'denied',
      error: denyMsg,
    });
    await k.orchestrator.handleMcpTool({ taskId, seatId: leadId, role: 'lead' }, 'board_post', { silent: true, text: '同步被拒' });
    const idxAfterSeg = emitted.length;
    adapters['claude-code'].emitEvent({
      type: 'tool_update',
      sessionId: h2.sessionId,
      backend: 'claude-code',
      turnId: t2,
      at: 8103,
      toolCallId: 'toolu_autodeny_2',
      status: 'failed',
      error: 'late failed after flush',
    });
    assert.equal(
      emitted.slice(idxAfterSeg).some((e) => e.event === 'turn/item'),
      false,
      'late failed after flushSegment must not create a new tool item',
    );
    assert.deepEqual(k.orchestrator.getTaskSnapshot(taskId).activeTurns![0]!.steps, []);
    const seg2 = k.store.board
      .page(taskId, undefined, 30)
      .find((e) => e.kind === 'agent_message' && e.turnId === t2 && (e.payload as AgentMessagePayload | null)?.segment === true)!;
    const seg2Step = (seg2.payload as AgentMessagePayload).steps![0]!;
    assert.equal(seg2Step.kind, 'tool');
    assert.equal(seg2Step.itemId, `${kt2}:1`);
    assert.equal(seg2Step.status, 'denied');
    assert.equal(seg2Step.error, denyMsg);
    adapters['claude-code'].finish(h2, 'end_turn');
    await waitFor(() => k.store.tasks.getSeat(taskId, leadId)?.runtime === 'idle', 'turn 2 idle');
  } finally {
    unsub();
    await k.close();
  }
});

test('late same-turnId tool_update during async captureAfter finalization never mutates sealed unconfirmed step (codex-interrupt-orphan window)', async () => {
  const adapters = makeFakeAdapters();
  adapters.codex.autoFinish = false;
  const k = await createKernel({ dbPath: ':memory:', startMcp: false, adapters });
  const emitted: CapturedEvent[] = [];
  const unsub = k.orchestrator.onEvent((event, payload) => {
    emitted.push({ event, payload });
  });

  try {
    const snap = await k.orchestrator.createTask({
      title: '异步检查点收尾窗口迟到事件封口测试',
      projectDir: null,
      lead: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'low' },
      permission: 'auto_edit',
    });
    const taskId = snap.task.id;
    const leadId = snap.task.leadSeatId;

    // Hold `captureAfter` with a controllable Promise to reproduce the async finalization window
    let releaseCaptureAfter!: () => void;
    let captureAfterEntered = false;
    const holdCaptureAfter = new Promise<void>((resolve) => {
      releaseCaptureAfter = resolve;
    });
    (k.orchestrator as unknown as { checkpoints: { captureAfter: () => Promise<void> } }).checkpoints.captureAfter = () => {
      captureAfterEntered = true;
      return holdCaptureAfter;
    };

    k.orchestrator.sendMessage({ taskId, text: '中断正在执行的命令', mentions: [], focusSeatId: null, clientMessageId: 'cap-win-1' });
    await waitFor(() => adapters.codex.sent.length === 1, 'turn 1 sent');
    const h = adapters.codex.sent[0]!.handle;
    const t = adapters.codex.sent[0]!.turnId;
    const kt = k.orchestrator.getTaskSnapshot(taskId).activeTurns![0]!.kernelTurnId!;

    // Running shell command
    adapters.codex.emitEvent({
      type: 'tool_call',
      sessionId: h.sessionId,
      backend: 'codex',
      turnId: t,
      at: 9001,
      toolCallId: 'exec-cap-orphan',
      name: 'shell',
      kind: 'execute',
      title: 'sleep 20',
      input: { command: 'sleep 20' },
      status: 'in_progress',
    });

    // Codex emits turn_end(interrupted) BEFORE the orphaned commandExecution item/completed arrives
    adapters.codex.finish(h, 'interrupted');
    assert.equal(captureAfterEntered, true, 'turn_end must enter async captureAfter finalization window');

    // Confirm the sealed turn emitted completed(unconfirmed) before captureAfter completes
    const toolEventsBeforeLate = emitted
      .filter(
        (e): e is { event: 'turn/item'; payload: TurnItemEvent } =>
          e.event === 'turn/item' && (e.payload as TurnItemEvent).itemId === `${kt}:1`,
      )
      .map((e) => e.payload);
    assert.deepEqual(
      toolEventsBeforeLate.map((e) => e.phase),
      ['started', 'completed'],
    );
    const liveFinalStep = toolEventsBeforeLate[1]!.step!;
    assert.equal(liveFinalStep.kind, 'tool');
    assert.equal(liveFinalStep.status, 'unconfirmed');
    assert.equal(liveFinalStep.output, undefined);

    const idxBeforeLate = emitted.length;

    // While captureAfter is STILL pending and turn is STILL in activeTurns, late same-turnId tool_update(completed) & text_delta arrive
    adapters.codex.emitEvent({
      type: 'tool_update',
      sessionId: h.sessionId,
      backend: 'codex',
      turnId: t,
      at: 9050,
      toolCallId: 'exec-cap-orphan',
      status: 'completed',
      output: 'late orphan output after interrupt',
    });
    adapters.codex.emitEvent({
      type: 'text_delta',
      sessionId: h.sessionId,
      backend: 'codex',
      turnId: t,
      messageId: 'm-late',
      text: 'late text',
      at: 9051,
    });

    // Zero new turn/item events emitted, and snapshot still matches live `unconfirmed` step identically
    assert.equal(
      emitted.slice(idxBeforeLate).some((e) => e.event === 'turn/item'),
      false,
      'sealed turn must reject late item events during captureAfter',
    );
    const midSnapSteps = k.orchestrator.getTaskSnapshot(taskId).activeTurns![0]!.steps;
    assert.equal(midSnapSteps.length, 1);
    assert.deepEqual(midSnapSteps[0], liveFinalStep);

    // Release captureAfter and verify persisted board_events matches live & snapshot identically
    releaseCaptureAfter();
    await waitFor(() => k.store.tasks.getSeat(taskId, leadId)?.runtime === 'idle', 'turn 1 finalized idle');
    const persistedMsg = k.store.board.page(taskId, undefined, 20).find((e) => e.kind === 'agent_message')!;
    const persistedSteps = (persistedMsg.payload as AgentMessagePayload).steps!;
    assert.equal(persistedSteps.length, 1);
    assert.deepEqual(persistedSteps[0], liveFinalStep);
  } finally {
    unsub();
    await k.close();
  }
});

test('long turn outlines split within the wire budget and retain every step, item ID and paragraph', async () => {
  const adapters = makeFakeAdapters();
  const claude = adapters['claude-code'];
  claude.autoFinish = false;
  const k = await createKernel({ dbPath: ':memory:', startMcp: false, adapters });

  try {
    const { task } = await k.orchestrator.createTask({
      title: '长回合摘要',
      projectDir: null,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
      permission: 'auto_edit',
    });
    k.orchestrator.sendMessage({
      taskId: task.id,
      text: '查看长回合',
      mentions: [],
      focusSeatId: null,
      clientMessageId: 'long-outline',
    });
    await waitFor(() => claude.sent.length === 1, 'lead turn started');
    const { handle } = claude.sent[0]!;
    const turn = k.orchestrator.getTaskSnapshot(task.id).activeTurns![0]!;
    const paragraphs = Array.from({ length: 150 }, (_, i) => `分析段落 ${i}`);
    for (const [i, paragraph] of paragraphs.entries()) {
      const base = { sessionId: handle.sessionId, backend: 'claude-code' as const, turnId: turn.turnId!, at: Date.now() };
      claude.emitEvent({ ...base, type: 'text_delta', messageId: null, text: paragraph });
      claude.emitEvent({
        ...base,
        type: 'tool_call',
        toolCallId: `read-${i}`,
        name: 'read_file',
        kind: 'read',
        title: '读取文件',
        input: { path: 'index.ts' },
        status: 'completed',
      });
    }
    claude.finish(handle, 'end_turn');
    await waitFor(() => k.store.tasks.getSeat(task.id, task.leadSeatId)?.runtime === 'idle', 'lead idle');
    const page = await k.rpc.call('board/page', { taskId: task.id, limit: 50 });
    const messages = page.flatMap((event: BoardEvent) =>
      event.kind === 'agent_message' && event.payload?.type === 'turn_message'
        ? [{ body: event.body, payload: event.payload satisfies TurnMessagePayload }]
        : [],
    );
    assert.ok(messages.length > 1);
    const ids = messages.flatMap(({ payload }) => {
      assert.ok(payload?.type === 'turn_message');
      assert.ok(Buffer.byteLength(JSON.stringify(payload)) <= 8192);
      return payload.flushedItemIds ?? [];
    });
    assert.deepEqual(
      messages.flatMap(({ body }) => (body ? body.split('\n\n') : [])),
      paragraphs,
    );
    assert.ok(turn.kernelTurnId);
    const { steps } = await k.rpc.call('turn/steps', { taskId: task.id, kernelTurnId: turn.kernelTurnId });
    assert.equal(steps.length, paragraphs.length * 2);
    assert.deepEqual(
      ids,
      steps.map((step) => step.itemId),
    );
    assert.equal(messages.filter(({ payload }) => payload?.type === 'turn_message' && payload.turnEnd).length, 1);
  } finally {
    await k.close();
  }
});
