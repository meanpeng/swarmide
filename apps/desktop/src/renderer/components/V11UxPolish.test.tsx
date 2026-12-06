import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { BackendModelList, BoardEvent, BoardSeq, CommandParams, CommandResult, ModelRef, TaskId, TurnId } from '@swarmide/shared';
import { App } from '../App';
import { createKernelTestHarness, createTempDir, seedStandardWorkspace, wrapKernelClient } from '../test/kernelTestHarness';
import { ModelPicker } from './ModelPicker';
import { MarkdownContent } from './MarkdownContent';

const asSeq = (n: number) => n as BoardSeq;

describe('V1.1 UX & Polish regression suite', () => {
  it('zero-modal draft mode lazily creates task on send and routes inherited workspace seat mentions', async () => {
    const h = createKernelTestHarness();
    const wsDir = createTempDir('swarmide-ui-v11-');
    await seedStandardWorkspace(h, { projectDir: wsDir, withoutPendingItems: true });
    const callSpy = vi.spyOn(h.client, 'call');
    const user = userEvent.setup();
    render(<App injectedClient={h.client} />);
    await screen.findByRole('heading', { name: '打开预览，我要调UI' });

    await user.click(screen.getByTestId('new-task-btn'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '新任务' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '展开右侧栏' }));
    expect(await screen.findByRole('region', { name: '工作区职位' })).toHaveTextContent('后端大师');
    expect(callSpy.mock.calls.filter(([m]) => m === 'task/create')).toHaveLength(0);

    await user.click(screen.getByTestId('composer-add-btn'));
    await user.click(screen.getByRole('menuitem', { name: /提及职位/ }));
    await user.click(await screen.findByRole('option', { name: /后端大师/ }));
    await user.keyboard('检查构建');
    await user.click(screen.getByTestId('composer-send-btn'));

    await waitFor(() => {
      const sendCall = callSpy.mock.calls.find(([m]) => m === 'composer/send');
      expect(sendCall).toBeDefined();
      const params = sendCall![1] as CommandParams<'composer/send'>;
      const seat = h.store.seatByHandle(params.taskId, '后端大师');
      expect(seat).not.toBeNull();
      expect(params.mentions).toEqual([expect.objectContaining({ seatId: seat!.id, handle: '后端大师' })]);
    });
  });

  it('ModelPicker collapses AGY tiers, hides 3p Claude, folds extra models, and switches reasoning effort', async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    const modelLists: BackendModelList[] = [
      { backend: 'codex', fetchedAt: Date.now(), error: null, models: [
        { modelId: 'gpt-6.2-astra', label: 'GPT-6.2 Astra', efforts: ['low', 'medium', 'high', 'xhigh'], isDefault: true },
        { modelId: 'gpt-5.3-codex', label: 'GPT-5.3 Codex', efforts: ['medium', 'high'], isDefault: false },
        { modelId: 'gpt-5.2-mini', label: 'GPT-5.2 Mini', efforts: ['low'], isDefault: false },
        { modelId: 'gpt-5.1-codex', label: 'GPT-5.1 Codex', efforts: ['medium'], isDefault: false },
      ] },
      { backend: 'antigravity', fetchedAt: Date.now(), error: null, models: [
        { modelId: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low)', efforts: ['low'], isDefault: false },
        { modelId: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen (Medium)', efforts: ['medium'], isDefault: true },
        { modelId: 'claude-sonnet-4-6-thinking', label: 'AGY 3p Claude', efforts: ['medium'], isDefault: false },
      ] },
    ];
    const value: ModelRef = { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' };
    render(<ModelPicker value={value} modelLists={modelLists} onChange={onChange} open onOpenChange={vi.fn()} />);

    const popover = screen.getByTestId('model-picker-popover');
    expect(popover).not.toHaveTextContent('AGY 3p Claude');
    expect(popover).toHaveTextContent('Gemini 4 Hydrogen');
    expect(popover).toHaveTextContent('更多模型');
    await user.click(screen.getByTestId('effort-option-xhigh'));
    expect(onChange).toHaveBeenCalledWith({ backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'xhigh' });
  });

  it('MarkdownContent renders GFM tables, TimelineView keeps persisted steps, and slow models/quota never block startup', async () => {
    render(<MarkdownContent content={'## 排查摘要\n\n| 后端 | 状态 |\n| --- | --- |\n| Claude Code | 正常 |\n\n```ts\nexport const ok = true;\n```'} />);
    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '复制' })).toBeInTheDocument();

    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    const never = new Promise<never>(() => {});
    const { client } = wrapKernelClient(h.client, async (m, params, fb) => {
      if (m === 'models/list') return (await never) as CommandResult<typeof m>;
      if (m === 'quota/refresh') throw new Error('RPC timeout: quota/refresh');
      if (m === 'board/page') {
        const page = (await fb()) as BoardEvent[];
        return [...page, {
          taskId: (params as CommandParams<'board/page'>).taskId as TaskId, seq: asSeq(998), kind: 'agent_message',
          from: { kind: 'seat', seatId: seed.leadId }, to: [], body: '前置段落\n\n收尾总结', refs: [],
          fromSnapshot: { handle: '主理', modelId: 'claude-opus-5-5', backend: 'claude-code' },
          payload: { steps: [{ kind: 'thought', text: '先检查' }, { kind: 'text', text: '前置段落' }, { kind: 'tool', toolCallId: 'tc-1', name: 'Read', toolKind: 'read', title: '读取 persisted-config.json', status: 'completed', output: '{"ok":true}' }, { kind: 'text', text: '收尾总结' }], turnEnd: { stopReason: 'end_turn', durationMs: 3000 } },
          turnId: 'lead-turn' as TurnId, createdAt: Date.now(),
        }] as CommandResult<typeof m>;
      }
      return fb();
    });
    render(<App injectedClient={client} />);
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '打开预览，我要调UI' })).toBeInTheDocument();
      expect(screen.getByText('前置段落')).toBeInTheDocument();
      expect(screen.getByText('收尾总结')).toBeInTheDocument();
      expect(screen.getAllByTestId('turn-process-toggle').map((t) => t.textContent)).toContain('已处理 · 查阅 1 项');
    });
    expect(screen.queryByText('未能连接到 Tutti 内核')).not.toBeInTheDocument();
  });
});
