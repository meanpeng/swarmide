import { beforeEach, describe, expect, it } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import { bootStandardApp } from '../test/componentTestHelpers';

describe('Deferred model switch on composer/drawer selection', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('stages model selection locally without calling seat/setModel until a new message is actually sent', async () => {
    const rpcLog: { method: string; params: unknown }[] = [];
    const { user } = await bootStandardApp({
      withoutPendingItems: true,
      overrideCall: async (method, params, fallback) => {
        if (method === 'seat/setModel' || method === 'composer/send') rpcLog.push({ method, params });
        return fallback();
      },
    });
    const trigger = await screen.findByTestId('model-picker-trigger');
    expect(trigger).toHaveTextContent('Opus 5.5');

    await user.click(trigger);
    await user.click(await screen.findByText('GPT-6.2-Astra'));
    expect(screen.getByTestId('model-picker-trigger')).toHaveTextContent('GPT-6.2-Astra');
    expect(screen.getByTestId('pending-model-badge')).toHaveTextContent('待切模型：GPT-6.2-Astra · 发送新消息时生效');
    expect(rpcLog.filter((r) => r.method === 'seat/setModel')).toHaveLength(0);

    expect(screen.queryByTestId('model-picker-popover')).toBeNull();
    await user.click(trigger);
    await user.click(screen.getByText('Opus 5.5'));
    expect(screen.queryByTestId('pending-model-badge')).not.toBeInTheDocument();
    expect(rpcLog.filter((r) => r.method === 'seat/setModel')).toHaveLength(0);

    expect(screen.queryByTestId('model-picker-popover')).toBeNull();
    await user.click(trigger);
    await user.click(screen.getByText('GPT-6.2-Astra'));
    expect(screen.getByTestId('pending-model-badge')).toBeInTheDocument();

    const editor = screen.getByTestId('composer-editor');
    await user.click(editor);
    await user.type(editor, '用新模型分析一下这个模块');
    await user.click(screen.getByTestId('composer-send-btn'));

    await waitFor(() => expect(rpcLog.map((r) => r.method)).toEqual(['seat/setModel', 'composer/send']));
    expect((rpcLog[0]!.params as { model: { backend: string; modelId: string } }).model).toMatchObject({
      backend: 'codex',
      modelId: 'gpt-6.2-astra',
    });
    await waitFor(() => expect(screen.queryByTestId('pending-model-badge')).not.toBeInTheDocument());
  });

  it('does not interrupt a running turn when staging a new model or attempting to send before the turn ends', async () => {
    const rpcLog: string[] = [];
    const { user } = await bootStandardApp({
      withoutPendingItems: true,
      onSeed: ({ h, seed }) => h.store.tasks.updateSeat(seed.taskUiId, seed.leadId, { runtime: 'running' }),
      overrideCall: async (method, _params, fallback) => {
        if (method === 'seat/setModel' || method === 'composer/send') rpcLog.push(method);
        return fallback();
      },
    });
    await user.click(await screen.findByTestId('model-picker-trigger'));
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
