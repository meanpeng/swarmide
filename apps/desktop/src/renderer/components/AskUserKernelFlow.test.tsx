import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AskUserGatePayload, BoardSeq, RpcFrame, TaskId } from '@swarmide/shared';
import { RpcDispatcher } from '../../../../../packages/kernel/src/rpc/dispatcher';
import { makeEnv } from '../../../../../packages/kernel/test/helpers/flow';
import type { SwarmDesktopApi } from '../../shared/desktopApi';
import { App } from '../App';
import { MessagePortKernelClient } from '../kernel/messagePortClient';

beforeEach(() => { window.localStorage.clear(); window.sessionStorage.clear(); });
afterEach(() => { vi.useRealTimers(); });

/** 真实内核 + RPC 分发器 + 桌面客户端，记录所有发出的请求帧。 */
function connect() {
  const env = makeEnv();
  const frames: RpcFrame[] = [];
  let receive: (frame: RpcFrame) => void = () => {};
  const rpc = new RpcDispatcher(env.orch);
  const connection = rpc.attach((frame) => receive(structuredClone(frame)));
  const desktopApi = {
    onKernelFrame(listener) { receive = listener; return () => { receive = () => {}; }; },
    sendKernelFrame(frame) { frames.push(frame); void connection.handleFrame(structuredClone(frame)); },
  } satisfies Pick<SwarmDesktopApi, 'onKernelFrame' | 'sendKernelFrame'>;
  const client = new MessagePortKernelClient({ desktopApi: desktopApi as SwarmDesktopApi });
  const requests = (method: string) => frames.filter((f) => f.kind === 'req' && f.method === method);
  const dispose = async () => { client.dispose(); connection.detach(); await env.cleanup(); };
  return { env, client, requests, dispose };
}

const gateOf = (env: ReturnType<typeof makeEnv>, taskId: TaskId, seq: number) => env.store.getEvent(taskId, seq as BoardSeq)!.payload as AskUserGatePayload;
const askReceiptNotices = () => screen.queryAllByTestId('system-notice').filter((n) => /回答了|自动采纳|关闭提问/.test(n.textContent ?? ''));

it('full access: first interaction pauses the real countdown once; answers merge into one receipt; an untouched ask times out into a receipt', async () => {
  // 内核在构造时捕获 Date.now，需先装假时钟（随真实时间推进）再建内核，超时阶段才能快进。
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
  const { env, client, requests, dispose } = connect();
  try {
    const { task } = await env.orch.createTask({ projectDir: null, lead: { backend: 'claude-code', modelId: 'm', effort: null }, permission: 'full_access' });
    const taskId = task.id;
    const lead = { taskId, seatId: task.leadSeatId, role: 'lead' as const };
    const { seq } = await env.orch.handleMcpTool(lead, 'ask_user', {
      questions: [
        { question: '构建失败后如何处理？', options: ['回滚', '重试'], recommendedIndex: 0 },
        { question: '通知谁？', options: ['主控', '全员'] },
      ],
    }) as { seq: number };
    expect(typeof gateOf(env, taskId, seq).autoResolveAt).toBe('number');

    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const view = render(<App injectedClient={client} />);
    try {
      await user.click(await screen.findByTestId(`sidebar-task-${taskId}`));
      const panel = within(await screen.findByTestId('ask-user-panel'));
      expect(panel.getByTestId('ask-user-countdown')).toHaveTextContent(/0[12]:\d\d 后按推荐继续/);
      await user.click(panel.getByRole('radio', { name: /重试/ }));
      await user.click(panel.getByRole('button', { name: '上一题' }));
      await waitFor(() => expect(gateOf(env, taskId, seq).timeoutPaused).toBe(true));
      expect(requests('gate/pauseAskUserTimeout')).toHaveLength(1);
      expect(panel.getByTestId('ask-user-countdown')).toHaveTextContent('已暂停自动提交');
      await user.click(panel.getByRole('button', { name: '下一题' }));
      await user.click(panel.getByRole('radio', { name: /全员/ }));
      expect(requests('gate/answerAskUser')).toHaveLength(0);
      await user.click(panel.getByRole('button', { name: /提交回答/ }));
      await waitFor(() => expect(gateOf(env, taskId, seq).resolvedBy).toBe('user'));
      expect(requests('gate/pauseAskUserTimeout')).toHaveLength(1);

      // 同一次提问只保留一条折叠回执：答案中的「失败」不会被系统通知当成警告条展开。
      const receiptSeq = gateOf(env, taskId, seq).receiptSeq!;
      await waitFor(() => expect(document.getElementById(`board-seq-${receiptSeq}`)).not.toBeNull());
      const row = document.getElementById(`board-seq-${seq}`)!;
      expect(row.contains(document.getElementById(`board-seq-${receiptSeq}`))).toBe(true);
      expect(within(row).getByTestId('ask-user-receipt')).toHaveTextContent(/已回答 @/);
      expect(screen.getAllByTestId('ask-user-receipt')).toHaveLength(1);
      expect(askReceiptNotices()).toHaveLength(0);
      expect(screen.queryByTestId('ask-user-panel')).toBeNull();

      // 无人操作：内核超时按推荐执行，面板消失，时间线出现单条超时回执。
      let timedSeq = 0;
      await act(async () => {
        ({ seq: timedSeq } = await env.orch.handleMcpTool(lead, 'ask_user', { question: '默认分支？', options: ['main', '(Recommended) develop'], timeoutSeconds: 30 }) as { seq: number });
      });
      await screen.findByTestId('ask-user-panel');
      await act(async () => { vi.advanceTimersByTime(30_500); });
      await waitFor(() => expect(gateOf(env, taskId, timedSeq).resolvedBy).toBe('timeout'));
      await waitFor(() => expect(screen.queryByTestId('ask-user-panel')).toBeNull());
      const timedRow = await waitFor(() => { const el = document.getElementById(`board-seq-${timedSeq}`); expect(el).not.toBeNull(); return el!; });
      expect(within(timedRow).getByTestId('ask-user-receipt')).toHaveTextContent(/已超时按推荐自动执行\s*·\s*\(Recommended\) develop/);
      expect(screen.getAllByTestId('ask-user-receipt')).toHaveLength(2);
      expect(askReceiptNotices()).toHaveLength(0);
      expect(requests('gate/pauseAskUserTimeout')).toHaveLength(1);
    } finally {
      view.unmount();
    }
  } finally {
    await dispose();
  }
});

it('shows a compact receipt row when the original question is outside the loaded page', async () => {
  const { env, client, dispose } = connect();
  try {
    const { task } = await env.orch.createTask({ projectDir: null, lead: { backend: 'claude-code', modelId: 'm', effort: null }, permission: 'ask' });
    const taskId = task.id;
    const lead = { taskId, seatId: task.leadSeatId, role: 'lead' as const };
    const { seq } = await env.orch.handleMcpTool(lead, 'ask_user', { question: '部署失败后如何处理？', options: ['回滚', '重试'] }) as { seq: number };
    for (let i = 0; i < 205; i++) await env.orch.handleMcpTool(lead, 'board_post', { silent: true, text: `历史记录 ${i}` });
    const { receiptSeq } = await client.call('gate/answerAskUser', { taskId, gateSeq: seq as BoardSeq, answers: [{ questionIndex: 0, selectedOptions: ['回滚'] }] });

    const user = userEvent.setup();
    const view = render(<App injectedClient={client} />);
    try {
      await user.click(await screen.findByTestId(`sidebar-task-${taskId}`));
      const notice = await screen.findByTestId('ask-user-receipt-notice');
      expect(document.getElementById(`board-seq-${seq}`)).toBeNull();
      expect(document.getElementById(`board-seq-${receiptSeq}`)?.contains(notice)).toBe(true);
      expect(notice).toHaveTextContent(/已回答 @.*·\s*回滚/);
      expect(notice).not.toHaveTextContent('部署失败后如何处理');
      await user.click(within(notice).getByRole('button'));
      expect(notice).toHaveTextContent('部署失败后如何处理');
      expect(askReceiptNotices()).toHaveLength(0);
    } finally {
      view.unmount();
    }
  } finally {
    await dispose();
  }
});
