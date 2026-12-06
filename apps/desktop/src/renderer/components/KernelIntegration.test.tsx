import { expandActionDock } from './actionDockTestUtils';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { type AskUserGatePayload, type RpcFrame } from '@swarmide/shared';
import { RpcDispatcher } from '../../../../../packages/kernel/src/rpc/dispatcher';
import { makeEnv, newTask, send } from '../../../../../packages/kernel/test/helpers/flow';
import type { SwarmDesktopApi } from '../../shared/desktopApi';
import { App } from '../App';
import { MessagePortKernelClient } from '../kernel/messagePortClient';

it('connects the desktop approval, old question, and recovery cards to the real kernel', async () => {
  const env = makeEnv();
  const frames: RpcFrame[] = [];
  let receive: (frame: RpcFrame) => void = () => {};
  const rpc = new RpcDispatcher(env.orch);
  const connection = rpc.attach((frame) => receive(structuredClone(frame)));
  const desktopApi = {
    onKernelFrame(listener) {
      receive = listener;
      return () => { receive = () => {}; };
    },
    sendKernelFrame(frame) {
      frames.push(frame);
      void connection.handleFrame(structuredClone(frame));
    },
  } satisfies Pick<SwarmDesktopApi, 'onKernelFrame' | 'sendKernelFrame'>;
  const client = new MessagePortKernelClient({ desktopApi: desktopApi as SwarmDesktopApi });

  try {
    const { taskId, leadId } = await newTask(env, 'claude-code');
    const lead = { taskId, seatId: leadId, role: 'lead' as const };
    const { seq: gateSeq } = await env.orch.handleMcpTool(lead, 'ask_user', {
      question: '发布目标？', options: ['测试环境', '本地'],
    }) as { seq: Parameters<typeof env.store.getEvent>[1] };
    for (let i = 0; i < 201; i++) {
      await env.orch.handleMcpTool(lead, 'board_post', { silent: true, text: `历史记录 ${i}` });
    }
    expect(env.orch.boardPage(taskId, undefined, 200).some((event) => event.seq === gateSeq)).toBe(false);
    const original = send(env, taskId, '运行构建', 'initial');
    await waitFor(() => expect(env.claude.sent).toHaveLength(1));
    const { handle, turnId } = env.claude.sent[0]!;
    env.claude.emitNorm({
      type: 'approval_request', sessionId: handle.sessionId, turnId, backend: handle.backend, at: Date.now(),
      nativeRequestId: 'build', toolCallId: null, title: '运行构建', command: 'npm run build', paths: [], options: [],
      rawInput: { tool: 'Bash', kind: 'command', swarmTool: false, input: { command: 'npm run build' } },
    });

    const user = userEvent.setup();
    const view = render(<App injectedClient={client} />);
    try {
      await expandActionDock();
      const allow = await screen.findByRole('button', { name: /本任务内同类都允许.*npm run build/ });
      await user.click(allow);
      await waitFor(() => expect(env.store.sessionAllow(taskId, leadId)).toHaveLength(1));
      expect(env.claude.approvalAnswers).toEqual([{ id: 'build', decision: { decision: 'allow', scope: 'once' } }]);

      // 待回答 ask_user 在输入框上方的问答面板作答；时间线不重复渲染待答卡片，只在回答后保留回执。
      const panel = within(await screen.findByTestId('ask-user-panel'));
      expect(within(screen.getByTestId('timeline-content')).queryByTestId('ask-user-option-0')).toBeNull();
      await user.click(panel.getByRole('radio', { name: /本地/ }));
      await user.click(panel.getByRole('button', { name: /提交回答/ }));
      expect(await screen.findByTestId('ask-user-receipt')).toHaveTextContent('本地');
      expect(screen.queryByTestId('ask-user-panel')).toBeNull();
      expect(frames.filter((frame) => frame.kind === 'req' && frame.method === 'gate/answerAskUser')).toEqual([
        expect.objectContaining({ params: { taskId, gateSeq, answers: [{ questionIndex: 0, selectedOptions: ['本地'] }] } }),
      ]);
      const gate = env.store.getEvent(taskId, gateSeq)!.payload as AskUserGatePayload;
      const repeated = await client.call('gate/answerAskUser', { taskId, gateSeq, answer: '', selectedOption: '本地' });
      expect(repeated.receiptSeq).toBe(gate.receiptSeq);
      expect(env.orch.getTaskSnapshot(taskId).pendingDecisionGates).toEqual([]);
      await waitFor(() => expect(env.claude.steered).toHaveLength(1));
      expect(env.claude.steered[0]!.input.text).toContain('本地');

      // Exceed auto-retry budget so the real kernel transitions the seat to `failed` and shows SeatRecoveryBanner
      env.store.updateSeatExt(taskId, leadId, { crashCount: 10 });
      act(() => env.claude.finish(handle, 'error'));
      const retry = await screen.findByTestId(`seat-retry-btn-${leadId}`);
      await user.click(retry);
      await waitFor(() => expect(env.claude.sent).toHaveLength(2));
      expect(env.claude.sent[1]!.input.text).toContain('运行构建');
      expect(frames.filter((frame) => frame.kind === 'req' && frame.method === 'seat/retry')).toHaveLength(1);
      expect(original.ok).toBe(true);

      await act(async () => {
        await env.orch.handleMcpTool(lead, 'ask_user', { question: '发布说明？' });
      });
      const customPanel = within(await screen.findByTestId('ask-user-panel'));
      await user.type(customPanel.getByPlaceholderText('输入你的回答…'), '只跑冒烟');
      await user.click(customPanel.getByRole('button', { name: /提交回答/ }));
      await waitFor(() => expect(env.orch.getTaskSnapshot(taskId).pendingDecisionGates).toEqual([]));
      await waitFor(() => expect(screen.getAllByTestId('ask-user-receipt').map((receipt) => receipt.textContent)).toEqual(
        expect.arrayContaining([expect.stringContaining('只跑冒烟')]),
      ));

      // 多题向导：单选点选自动跳题，末题手动提交结构化答案。
      let multiSeq = 0;
      await act(async () => {
        ({ seq: multiSeq } = await env.orch.handleMcpTool(lead, 'ask_user', {
          questions: [
            { question: '部署区域？', options: ['华东', '华北'], recommendedIndex: 1 },
            { question: '需要哪些检查？', options: ['单测', 'E2E', '构建'], multiSelect: true },
          ],
        }) as { seq: number });
      });
      const multiPanel = within(await screen.findByTestId('ask-user-panel'));
      await user.click(multiPanel.getByRole('radio', { name: /华东/ }));
      expect(multiPanel.getByTestId('ask-user-progress')).toHaveTextContent('2/2');
      await user.click(multiPanel.getByRole('checkbox', { name: /单测/ }));
      await user.click(multiPanel.getByRole('checkbox', { name: /构建/ }));
      await user.click(multiPanel.getByRole('button', { name: /提交回答/ }));
      await waitFor(() => expect((env.store.getEvent(taskId, multiSeq as never)!.payload as AskUserGatePayload).answers).toEqual([
        { questionIndex: 0, selectedOptions: ['华东'] },
        { questionIndex: 1, selectedOptions: ['单测', '构建'] },
      ]));

      // 关闭提问：内核暂停任务，时间线显示已取消回执。
      let cancelSeq = 0;
      await act(async () => {
        ({ seq: cancelSeq } = await env.orch.handleMcpTool(lead, 'ask_user', { question: '还要继续吗？', options: ['继续', '停止'] }) as { seq: number });
      });
      await user.click(await screen.findByTestId('ask-user-close'));
      await waitFor(() => expect(env.store.getTask(taskId)!.status).toBe('paused'));
      expect((env.store.getEvent(taskId, cancelSeq as never)!.payload as AskUserGatePayload).resolvedBy).toBe('cancelled');
      expect(frames.filter((frame) => frame.kind === 'req' && frame.method === 'gate/cancelAskUser')).toHaveLength(1);
      await waitFor(() => expect(screen.getAllByTestId('ask-user-receipt').some((r) => r.textContent?.includes('已取消提问并暂停任务'))).toBe(true));
      // 取消与回答的系统事件已并入各自回执，不再另起系统通知行。
      expect(screen.queryAllByTestId('system-notice').filter((n) => /关闭提问|回答了/.test(n.textContent ?? ''))).toHaveLength(0);
      expect(screen.queryByTestId('ask-user-panel')).toBeNull();
    } finally {
      view.unmount();
    }
  } finally {
    client.dispose();
    connection.detach();
    await env.cleanup();
  }
});
