import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { AbsPath, BoardSeq } from '@swarmide/shared';
import type { StoredTurnMessage } from '../src/util/turn-message';
import { createKernel } from '../src/kernel';
import { flush, makeFakeAdapters } from './helpers/flow';
import { databaseForTest } from './helpers/kernel';

function initTempRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@swarmide.local'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'SwarmIDE Test'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), 'init\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
}

async function waitFor(pred: () => boolean, label: string, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`waitFor timeout: ${label}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

test('graceful shutdown order: stops accepting RPC/MCP -> drains in-flight work -> closes MCP server -> closes SQLite last', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-shutdown-order-'));
  const sockPath = path.join(base, 'mcp.sock');
  const adapters = makeFakeAdapters();
  adapters['claude-code'].autoFinish = false;

  const timeline: string[] = [];
  let releaseInflightRpc!: () => void;
  const inflightRpcGate = new Promise<void>((r) => {
    releaseInflightRpc = r;
  });

  const k = await createKernel({
    dataDir: base as AbsPath,
    dbPath: path.join(base, 'kernel.sqlite'),
    socketPath: sockPath,
    startMcp: true,
    adapters,
  });

  try {
    const snap = await k.orchestrator.createTask({
      title: '关停次序测试',
      projectDir: null,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
      permission: 'auto_edit',
    });
    const leadGrant = k.mcpServer!.issueToken(snap.task.id, snap.task.leadSeatId, 'lead');

    // Wrap mcpServer.close and store.close to record exact order
    const origMcpClose = k.mcpServer!.close.bind(k.mcpServer!);
    k.mcpServer!.close = async () => {
      timeline.push('mcp:close:start');
      await origMcpClose();
      timeline.push('mcp:close:done');
    };
    const origStoreClose = k.store.close.bind(k.store);
    k.store.close = () => {
      timeline.push('store:close');
      origStoreClose();
    };

    // Start an in-flight RPC that touches SQLite right before resolving,
    // plus an in-flight MCP tool call whose handler awaits a deferred gate.
    let releaseInflightMcp!: () => void;
    const inflightMcpGate = new Promise<void>((r) => {
      releaseInflightMcp = r;
    });
    const origHandleMcp = k.orchestrator.handleMcpTool.bind(k.orchestrator);
    k.orchestrator.handleMcpTool = async (ctx, name, args) => {
      if (name === 'board_read') {
        await inflightMcpGate;
        assert.equal(k.store.tasks.listTasks(true).length, 1);
        timeline.push('inflight_mcp:done');
      }
      return origHandleMcp(ctx, name, args);
    };
    const inflightMcp = k.mcpServer!.handleRequest({
      id: 1,
      seatId: leadGrant.seatId,
      token: leadGrant.token,
      op: 'call_tool',
      name: 'board_read',
      arguments: {},
    });
    const inflightRpc = (async () => {
      await inflightRpcGate;
      // Store MUST still be open while in-flight request finishes!
      assert.equal(k.store.tasks.listTasks(true).length, 1);
      timeline.push('inflight_rpc:done');
    })();
    await flush();

    // Initiate graceful shutdown
    const closing = k.close(inflightRpc);

    // 1. Immediately stops accepting NEW RPC and MCP requests
    await assert.rejects(() => k.rpc.call('task/list', {}), /正在关闭|shutting down/i);
    const mcpRejected = await k.mcpServer!.handleRequest({
      id: 99,
      seatId: leadGrant.seatId,
      token: leadGrant.token,
      op: 'list_tools',
    });
    assert.equal(mcpRejected.ok, false);
    assert.match(mcpRejected.error?.message ?? '', /shutting down/i);
    timeline.push('new_requests:rejected');

    // While in-flight RPC & MCP calls are still pending, neither mcpServer.close nor store.close may run
    await flush();
    assert.equal(timeline.includes('mcp:close:start'), false);
    assert.equal(timeline.includes('store:close'), false);

    // Release in-flight MCP & RPC requests and let shutdown complete
    releaseInflightMcp();
    releaseInflightRpc();
    const mcpRes = await inflightMcp;
    assert.equal(mcpRes.ok, true, 'in-flight MCP request must finish cleanly before teardown');
    await closing;

    assert.equal(fs.existsSync(sockPath), false, 'MCP socket file must be removed');
    assert.deepEqual(timeline, [
      'new_requests:rejected',
      'inflight_mcp:done',
      'inflight_rpc:done',
      'mcp:close:start',
      'mcp:close:done',
      'store:close',
    ]);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('graceful shutdown drains an already-received turn_end waiting on captureAfter without downgrading to unknown_outcome', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-shutdown-turnend-'));
  try {
    const repoDir = path.join(base, 'repo') as AbsPath;
    initTempRepo(repoDir);
    const adapters = makeFakeAdapters();
    adapters['claude-code'].autoFinish = false;
    const k = await createKernel({
      dataDir: path.join(base, 'data') as AbsPath,
      dbPath: ':memory:',
      worktreeRoot: path.join(base, 'wt') as AbsPath,
      startMcp: false,
      adapters,
    });

    const snap = await k.orchestrator.createTask({
      title: '关停回合收尾测试',
      projectDir: repoDir,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
      permission: 'auto_edit',
    });
    const taskId = snap.task.id;
    const leadId = snap.task.leadSeatId;

    // Delay checkpoint.captureAfter on a manual gate
    let releaseCapture!: () => void;
    const captureGate = new Promise<void>((r) => {
      releaseCapture = r;
    });
    const checkpoints = (k.orchestrator as unknown as { checkpoints: { captureAfter: (...a: unknown[]) => Promise<void> | undefined } })
      .checkpoints;
    const origCaptureAfter = checkpoints.captureAfter.bind(checkpoints);
    checkpoints.captureAfter = (...args: unknown[]) => captureGate.then(() => origCaptureAfter(...args));

    k.orchestrator.sendMessage({
      taskId,
      text: '执行并等待收尾',
      mentions: [],
      focusSeatId: null,
      clientMessageId: 'sd-turn-1',
    });
    await waitFor(() => adapters['claude-code'].sent.length === 1, 'lead turn started');
    const handle = adapters['claude-code'].sent[0]!.handle;
    adapters['claude-code'].text(handle, '关停前已完成回复');

    // Emit normal turn_end while captureAfter is held
    adapters['claude-code'].finish(handle, 'end_turn', {
      inputTokens: 120,
      outputTokens: 50,
      cachedInputTokens: 10,
      cacheWriteTokens: 0,
      reasoningTokens: null,
    });
    await flush();

    // Inspect DB state right before store.close() runs inside k.close()
    interface PreCloseCheck {
      consumed: number;
      unknown: number;
      stopReason: string | undefined;
      turns: number;
      outputTokens: number;
      lastReadSeq: BoardSeq | null;
    }
    let preCloseCheck: PreCloseCheck | null = null;
    const origClose = k.store.close.bind(k.store);
    k.store.close = () => {
      const msg = k.store.board.page(taskId, undefined, 20).find((e) => e.kind === 'agent_message');
      const sessRow = databaseForTest(k.store)
        .db.prepare('SELECT turns, output_tokens FROM engine_sessions WHERE id = ?')
        .get(handle.sessionId) as { turns: number; output_tokens: number };
      preCloseCheck = {
        consumed: k.store.board.deliveriesFor(taskId, leadId, ['consumed']).length,
        unknown: k.store.board.deliveriesFor(taskId, leadId, ['unknown_outcome']).length,
        stopReason: (msg?.payload as StoredTurnMessage | null)?.turnEnd?.stopReason,
        turns: sessRow.turns,
        outputTokens: sessRow.output_tokens,
        lastReadSeq: k.store.tasks.getSeat(taskId, leadId)?.lastReadSeq ?? null,
      };
      origClose();
    };

    const closing = k.close();
    await flush();
    releaseCapture();
    await closing;

    const checked = preCloseCheck as PreCloseCheck | null;
    assert.ok(checked, 'store.close must have run');
    assert.equal(checked.consumed, 1, 'delivery must be consumed, not unknown_outcome');
    assert.equal(checked.unknown, 0, 'delivery must not be downgraded to unknown_outcome');
    assert.equal(checked.stopReason, 'end_turn', 'original stopReason must be preserved');
    assert.equal(checked.turns, 1, 'session turns must be saved');
    assert.equal(checked.outputTokens, 50, 'session output_tokens must be saved');
    assert.ok(checked.lastReadSeq !== null && checked.lastReadSeq >= 1, 'lastReadSeq must be updated');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
