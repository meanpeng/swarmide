import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../App';
import { createKernelTestHarness, seedStandardWorkspace, wrapKernelClient } from '../test/kernelTestHarness';

describe('Deferred model switch on composer/drawer selection', () => {
  beforeEach(() => { window.localStorage.clear(); });

  it('stages model selection locally without calling seat/setModel until a new message is actually sent', async () => {
    const h = createKernelTestHarness();
    await seedStandardWorkspace(h, { withoutPendingItems: true });
    const rpcLog: { method: string; params: unknown }[] = [];
    const { client } = wrapKernelClient(h.client, async (method, params, fallback) => {
      if (method === 'seat/setModel' || method === 'composer/send') rpcLog.push({ method, params });
      return fallback();
    });

    const user = userEvent.setup();
    render(<App injectedClient={client} />);
    const trigger = await screen.findByTestId('model-picker-trigger');
    expect(trigger).toHaveTextContent('Opus 5.5');

    // 切换模型：仅前端暂存，不触发 seat/setModel
    await user.click(trigger);
    await user.click(await screen.findByText('GPT-6.2-Astra'));
    expect(screen.getByTestId('model-picker-trigger')).toHaveTextContent('GPT-6.2-Astra');
    expect(screen.getByTestId('pending-model-badge')).toHaveTextContent('待切模型：GPT-6.2-Astra · 发送新消息时生效');
    expect(rpcLog.filter((r) => r.method === 'seat/setModel')).toHaveLength(0);

    // 切回原模型：清除待切换提示，依然不触发任何 RPC
    await user.click(screen.getByText('Opus 5.5'));
    expect(screen.queryByTestId('pending-model-badge')).not.toBeInTheDocument();
    expect(rpcLog.filter((r) => r.method === 'seat/setModel')).toHaveLength(0);

    // 再次切到 GPT-6.2-Astra 并发送新消息：先 seat/setModel 再 composer/send
    await user.click(screen.getByText('GPT-6.2-Astra'));
    expect(screen.getByTestId('pending-model-badge')).toBeInTheDocument();

    const editor = screen.getByTestId('composer-editor');
    await user.click(editor);
    await user.type(editor, '用新模型分析一下这个模块');
    await user.click(screen.getByTestId('composer-send-btn'));

    await waitFor(() => {
      expect(rpcLog.map((r) => r.method)).toEqual(['seat/setModel', 'composer/send']);
    });
    expect((rpcLog[0]!.params as { model: { backend: string; modelId: string } }).model).toMatchObject({
      backend: 'codex',
      modelId: 'gpt-6.2-astra',
    });
    await waitFor(() => expect(screen.queryByTestId('pending-model-badge')).not.toBeInTheDocument());
  });

  it('does not interrupt a running turn when staging a new model or attempting to send before the turn ends', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    h.store.updateSeat(seed.taskUiId, seed.leadId, { runtime: 'running' });

    const rpcLog: string[] = [];
    const { client } = wrapKernelClient(h.client, async (method, _params, fallback) => {
      if (method === 'seat/setModel' || method === 'composer/send') rpcLog.push(method);
      return fallback();
    });

    const user = userEvent.setup();
    render(<App injectedClient={client} />);
    const trigger = await screen.findByTestId('model-picker-trigger');

    await user.click(trigger);
    await user.click(await screen.findByText('GPT-6.2-Astra'));
    expect(screen.getByTestId('pending-model-badge')).toHaveTextContent('当前回合结束后可发送');
    expect(rpcLog).toEqual([]);

    const editor = screen.getByTestId('composer-editor');
    await user.click(editor);
    await user.type(editor, '等下用新模型跑');
    await user.click(screen.getByTestId('composer-send-btn'));

    expect(await screen.findByTestId('send-error-banner')).toHaveTextContent('当前回合仍在运行');
    expect(rpcLog).toEqual([]);
  });
});
