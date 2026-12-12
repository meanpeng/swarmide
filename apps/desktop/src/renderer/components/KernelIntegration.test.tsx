import { expandActionDock } from './actionDockTestUtils';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { type AskUserGatePayload } from '@swarmide/shared';
import { newTask, send } from '../../../../../packages/kernel/test/helpers/flow';
import { App } from '../App';
import { connectRealKernel } from '../test/componentTestHelpers';

it('connects the desktop approval, old question, and recovery cards to the real kernel', async () => {
  const { env, client, requests, dispose } = connectRealKernel();

  try {
    const { taskId, leadId } = await newTask(env, 'claude-code');
    const lead = { taskId, seatId: leadId, role: 'lead' as const };
    const { seq: gateSeq } = (await env.orch.handleMcpTool(lead, 'ask_user', {
      questions: [{ question: '发布目标？', options: ['测试环境', '本地'] }],
    })) as { seq: Parameters<typeof env.store.board.getEvent>[1] };
    for (let i = 0; i < 201; i++) {
      await env.orch.handleMcpTool(lead, 'board_post', { silent: true, text: `历史记录 ${i}` });
    }
    expect(env.orch.boardPage(taskId, undefined, 200).some((event) => event.seq === gateSeq)).toBe(false);
    const original = send(env, taskId, '运行构建', 'initial');
    await waitFor(() => expect(env.claude.sent).toHaveLength(1));
    const { handle, turnId } = env.claude.sent[0]!;
    env.claude.emitNorm({
      type: 'approval_request',
      sessionId: handle.sessionId,
      turnId,
      backend: handle.backend,
      at: Date.now(),
      nativeRequestId: 'build',
      toolCallId: null,
      title: '运行构建',
      command: 'npm run build',
      paths: [],
      options: [],
      rawInput: { tool: 'Bash', kind: 'command', swarmTool: false, input: { command: 'npm run build' } },
    });

    const user = userEvent.setup();
    const view = render(<App injectedClient={client} />);
    try {
      await expandActionDock();
      await user.click(await screen.findByRole('button', { name: /本任务内同类都允许.*npm run build/ }));
      await waitFor(() => expect(env.store.workflow.sessionAllow(taskId, leadId)).toHaveLength(1));
      expect(env.claude.approvalAnswers).toEqual([{ id: 'build', decision: { decision: 'allow', scope: 'once' } }]);

      const panel = within(await screen.findByTestId('ask-user-panel'));
      expect(within(screen.getByTestId('timeline-content')).queryByTestId('ask-user-option-0')).toBeNull();
      await user.click(panel.getByRole('radio', { name: /本地/ }));
      await user.click(panel.getByRole('button', { name: /提交回答/ }));
      expect(await screen.findByTestId('ask-user-receipt')).toHaveTextContent('本地');
      expect(screen.queryByTestId('ask-user-panel')).toBeNull();
      expect(requests('gate/answerAskUser')).toEqual([
        expect.objectContaining({ params: { taskId, gateSeq, answers: [{ questionIndex: 0, selectedOptions: ['本地'] }] } }),
      ]);
      const gate = env.store.board.getEvent(taskId, gateSeq)!.payload as AskUserGatePayload;
      const repeated = await client.call('gate/answerAskUser', {
        taskId,
        gateSeq,
        answers: [{ questionIndex: 0, selectedOptions: ['本地'] }],
      });
      expect(repeated.receiptSeq).toBe(gate.receiptSeq);
      expect(env.orch.getTaskSnapshot(taskId).attention.filter((item) => item.lane === 'decision' && item.source === 'gate')).toEqual([]);
      await waitFor(() => expect(env.claude.steered).toHaveLength(1));
      expect(env.claude.steered[0]!.input.text).toContain('本地');

      env.store.tasks.updateSeatExt(taskId, leadId, { crashCount: 10 });
      act(() => env.claude.finish(handle, 'error'));
      await user.click(await screen.findByTestId(`seat-retry-btn-${leadId}`));
      await waitFor(() => expect(env.claude.sent).toHaveLength(2));
      expect(env.claude.sent[1]!.input.text).toContain('运行构建');
      expect(requests('seat/retry')).toHaveLength(1);
      expect(original.ok).toBe(true);

      await act(async () => {
        await env.orch.handleMcpTool(lead, 'ask_user', { questions: [{ question: '发布说明？' }] });
      });
      const customPanel = within(await screen.findByTestId('ask-user-panel'));
      await user.type(customPanel.getByPlaceholderText('输入你的回答…'), '只跑冒烟');
      await user.click(customPanel.getByRole('button', { name: /提交回答/ }));
      await waitFor(() =>
        expect(env.orch.getTaskSnapshot(taskId).attention.filter((item) => item.lane === 'decision' && item.source === 'gate')).toEqual([]),
      );
      await waitFor(() =>
        expect(screen.getAllByTestId('ask-user-receipt').map((r) => r.textContent)).toEqual(
          expect.arrayContaining([expect.stringContaining('只跑冒烟')]),
        ),
      );

      let multiSeq = 0;
      await act(async () => {
        ({ seq: multiSeq } = (await env.orch.handleMcpTool(lead, 'ask_user', {
          questions: [
            { question: '部署区域？', options: ['华东', '华北'], recommendedIndex: 1 },
            { question: '需要哪些检查？', options: ['单测', 'E2E', '构建'], multiSelect: true },
          ],
        })) as { seq: number });
      });
      const multiPanel = within(await screen.findByTestId('ask-user-panel'));
      await user.click(multiPanel.getByRole('radio', { name: /华东/ }));
      expect(multiPanel.getByTestId('ask-user-progress')).toHaveTextContent('2/2');
      await user.click(multiPanel.getByRole('checkbox', { name: /单测/ }));
      await user.click(multiPanel.getByRole('checkbox', { name: /构建/ }));
      await user.click(multiPanel.getByRole('button', { name: /提交回答/ }));
      await waitFor(() =>
        expect((env.store.board.getEvent(taskId, multiSeq as never)!.payload as AskUserGatePayload).answers).toEqual([
          { questionIndex: 0, selectedOptions: ['华东'] },
          { questionIndex: 1, selectedOptions: ['单测', '构建'] },
        ]),
      );

      let cancelSeq = 0;
      await act(async () => {
        ({ seq: cancelSeq } = (await env.orch.handleMcpTool(lead, 'ask_user', {
          questions: [{ question: '还要继续吗？', options: ['继续', '停止'] }],
        })) as { seq: number });
      });
      await user.click(await screen.findByTestId('ask-user-close'));
      await waitFor(() => expect(env.store.tasks.getTask(taskId)!.status).toBe('paused'));
      expect((env.store.board.getEvent(taskId, cancelSeq as never)!.payload as AskUserGatePayload).resolvedBy).toBe('cancelled');
      expect(requests('gate/cancelAskUser')).toHaveLength(1);
      await waitFor(() =>
        expect(screen.getAllByTestId('ask-user-receipt').some((r) => r.textContent?.includes('已取消提问并暂停任务'))).toBe(true),
      );
      expect(screen.queryAllByTestId('system-notice').filter((n) => /关闭提问|回答了/.test(n.textContent ?? ''))).toHaveLength(0);
      expect(screen.queryByTestId('ask-user-panel')).toBeNull();
    } finally {
      view.unmount();
    }
  } finally {
    await dispose();
  }
});
