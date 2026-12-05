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

      // Pending ask_user is answered directly inline in TimelineView (no duplicate card in ActionDock)
      const timeline = within(screen.getByTestId('timeline-content'));
      await user.click(timeline.getByRole('button', { name: '本地' }));
      await user.click(timeline.getByRole('button', { name: '提交回答' }));
      expect(await screen.findByTestId('ask-user-receipt')).toHaveTextContent('本地');
      expect(frames.filter((frame) => frame.kind === 'req' && frame.method === 'gate/answerAskUser')).toEqual([
        expect.objectContaining({ params: { taskId, gateSeq, answer: '', selectedOption: '本地' } }),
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
      const customTimeline = within(screen.getByTestId('timeline-content'));
      await user.type(await customTimeline.findByPlaceholderText('输入你的回答…'), '只跑冒烟');
      await user.click(customTimeline.getByRole('button', { name: '提交回答' }));
      await waitFor(() => expect(env.orch.getTaskSnapshot(taskId).pendingDecisionGates).toEqual([]));
      expect(screen.getAllByTestId('ask-user-receipt').map((receipt) => receipt.textContent)).toEqual(
        expect.arrayContaining([expect.stringContaining('只跑冒烟')]),
      );
    } finally {
      view.unmount();
    }
  } finally {
    client.dispose();
    connection.detach();
    await env.cleanup();
  }
});
