import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createKernel } from '../src/kernel';
import { FlowAdapter, flush, hireSeats, makeFakeAdapters } from './helpers/flow';

test('native title events from lead upgrade fallback title without overwriting user custom titles or member noise', async () => {
  const adapters = makeFakeAdapters();
  const k = await createKernel({ dbPath: ':memory:', startMcp: false, adapters });
  try {
    const codex = adapters.codex as FlowAdapter;
    const claude = adapters['claude-code'] as FlowAdapter;

    // 1. 新任务发送第一条消息后，先生成首句截断占位标题，再由主控原生 title 升级
    const t1 = await k.orchestrator.createTask({
      title: '新任务', projectDir: null,
      lead: { backend: 'codex', modelId: 'gpt-6.2-sol', effort: null },
      permission: 'ask',
    });
    const lead1 = t1.seats[0]!;
    k.orchestrator.sendMessage({
      taskId: t1.task.id,
      text: '帮我查一下会话中途切换模型的上下文逻辑以及多账号额度探测应该怎么设计',
      mentions: [], focusSeatId: null, clientMessageId: 'msg-1',
    });
    await flush(30);
    const placeholder = k.store.getTask(t1.task.id)!.title;
    assert.ok(placeholder.endsWith('…'));

    const leadSession1 = k.store.getSeat(t1.task.id, lead1.id)!.currentSessionId!;
    codex.emitNorm({ sessionId: leadSession1, backend: 'codex', turnId: null, at: Date.now(), type: 'title', title: '模型切换与多账号额度设计' });
    assert.equal(k.store.getTask(t1.task.id)!.title, '模型切换与多账号额度设计');

    // 后续再次推送不会反复覆写已升级标题
    codex.emitNorm({ sessionId: leadSession1, backend: 'codex', turnId: null, at: Date.now(), type: 'title', title: '另一个标题' });
    assert.equal(k.store.getTask(t1.task.id)!.title, '模型切换与多账号额度设计');

    // 2. 用户手动重命名后，原生 title 不覆盖用户标题
    const t2 = await k.orchestrator.createTask({
      title: '新任务', projectDir: null,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
      permission: 'ask',
    });
    const lead2 = t2.seats[0]!;
    k.orchestrator.sendMessage({ taskId: t2.task.id, text: '排查登录报错', mentions: [], focusSeatId: null, clientMessageId: 'msg-2' });
    await flush(30);
    k.orchestrator.renameTask(t2.task.id, '我的自定义标题');
    const leadSession2 = k.store.getSeat(t2.task.id, lead2.id)!.currentSessionId!;
    claude.emitNorm({ sessionId: leadSession2, backend: 'claude-code', turnId: null, at: Date.now(), type: 'title', title: 'AI 自动标题' });
    assert.equal(k.store.getTask(t2.task.id)!.title, '我的自定义标题');

    // 3. 子代理发出的 title 事件不会修改主任务标题
    const t3 = await k.orchestrator.createTask({
      title: '新任务', projectDir: null,
      lead: { backend: 'codex', modelId: 'gpt-6.2-sol', effort: null },
      permission: 'full_access',
    });
    const [member] = await hireSeats(k.orchestrator, t3.task.id, t3.seats[0]!.id, [{
      handle: '后端开发', access: 'read', backend: 'codex', modelId: 'gpt-6.2-sol',
    }]);
    k.orchestrator.sendMessage({ taskId: t3.task.id, text: '让后端开发看下', mentions: [{ seatId: member!.id, handle: '后端开发', start: 0, end: 5 }], focusSeatId: member!.id, clientMessageId: 'msg-3' });
    await flush(30);
    const beforeTitle = k.store.getTask(t3.task.id)!.title;
    const memberSession = k.store.getSeat(t3.task.id, member!.id)!.currentSessionId!;
    codex.emitNorm({ sessionId: memberSession, backend: 'codex', turnId: null, at: Date.now(), type: 'title', title: '子代理私有标题' });
    assert.equal(k.store.getTask(t3.task.id)!.title, beforeTitle);
  } finally {
    await k.close();
  }
});
