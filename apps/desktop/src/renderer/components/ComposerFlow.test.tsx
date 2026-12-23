import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { BoardSeq, CommandParams, CommandResult, SeatId } from '@swarmide/shared';
import { App } from '../App';
import {
  createKernelTestHarness,
  createTempDir,
  createTempGitRepo,
  seedStandardWorkspace,
  wrapKernelClient,
} from '../test/kernelTestHarness';
import { bootStandardApp, createDeferred, renderWithSwarm } from '../test/componentTestHelpers';
import { Composer } from './Composer';

const asSeq = (n: number) => n as BoardSeq;

describe('Composer flow: draft creation, pickers, follow-up modes, mention lifecycle & send idempotency', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it('zero-modal draft mode lazily creates task on send and routes inherited workspace seat mentions', async () => {
    const { h, client, user } = await bootStandardApp({ projectDir: createTempDir('swarmide-ui-draft-'), withoutPendingItems: true });
    const callSpy = vi.spyOn(client, 'call');

    await user.click(screen.getByTestId('new-task-btn'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '新任务' })).toBeInTheDocument();
    expect(screen.getByTestId('draft-welcome')).toHaveTextContent('要做点什么？');
    expect(await screen.findByRole('button', { name: /沿用上次的编队：主控、.*后端大师/ })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '展开右侧栏' }));
    expect(await screen.findByRole('region', { name: '工作区成员' })).toHaveTextContent('后端大师');
    expect(callSpy.mock.calls.filter(([m]) => m === 'task/create')).toHaveLength(0);

    await user.click(screen.getByTestId('composer-add-btn'));
    await user.click(screen.getByRole('menuitem', { name: /提及成员/ }));
    await user.click(await screen.findByRole('option', { name: /后端大师/ }));
    await user.keyboard('检查构建');
    await user.click(screen.getByTestId('composer-send-btn'));

    await waitFor(() => {
      const sendCall = callSpy.mock.calls.find(([m]) => m === 'composer/send');
      expect(sendCall).toBeDefined();
      const params = sendCall![1] as CommandParams<'composer/send'>;
      const seat = h.store.tasks.seatByHandle(params.taskId, '后端大师');
      expect(seat).not.toBeNull();
      expect(params.mentions).toEqual([expect.objectContaining({ seatId: seat!.id, handle: '后端大师' })]);
    });
  });

  it('# file picker attaches files & / slash command palette executes /diff', async () => {
    const repo = createTempGitRepo({
      'src/renderer/components/Composer.tsx': 'export const C = 1;\n',
      'src/app.ts': 'export const a = 1;\n',
    });
    repo.writeFile('src/app.ts', 'export const a = 2;\n');
    const sent: CommandParams<'composer/send'>[] = [];
    const { user } = await bootStandardApp({
      projectDir: repo.repoDir,
      withoutPendingItems: true,
      overrideCall: async (m, p, fb) => {
        if (m === 'composer/send') sent.push(p as CommandParams<'composer/send'>);
        return fb();
      },
    });

    await user.click(await screen.findByTestId('composer-editor'));
    await user.keyboard('#Composer');
    await waitFor(() => expect(screen.getByTestId('file-picker-popup')).toHaveTextContent('Composer.tsx'));
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByTestId('attachment-strip')).toHaveTextContent('Composer.tsx'));
    await user.keyboard('帮我重构');
    await user.click(screen.getByTestId('composer-send-btn'));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.attachments?.[0]?.relativePath).toContain('Composer.tsx');

    await act(async () => {
      screen.getByTestId('composer-editor').focus();
    });
    await user.keyboard('/di');
    const slashPopup = await screen.findByTestId('slash-command-popup');
    const diffOption = await screen.findByRole('option', { name: /^\/diff\b/, selected: true });
    expect(slashPopup).toContainElement(diffOption);
    await user.keyboard('{Enter}');
    await user.click(await screen.findByTestId('delivery-item-workspace'));
    expect(await screen.findByTestId('git-commit-bar')).toBeInTheDocument();
  });

  it('running seat keeps Stop button and allows mid-turn Steer/Queue send', async () => {
    const { h, seed, client, user } = await bootStandardApp({ withoutPendingItems: true });
    await h.startRunningTurn(seed.taskUiId, seed.leadId, '开始执行长任务');
    const spy = vi.spyOn(client, 'call');
    await screen.findByRole('button', { name: '停止当前回合' });
    await user.click(screen.getByTestId('composer-editor'));
    await user.keyboard('顺便跑单测');
    expect(await screen.findByTestId('steer-mode-badge')).toBeInTheDocument();
    await user.click(screen.getByTestId('composer-send-btn'));
    await waitFor(() => expect(spy.mock.calls.some(([m]) => m === 'composer/send')).toBe(true));
  });

  it('Composer computes send-time followUpMode synchronously even when previewRoute is delayed', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    await h.startRunningTurn(seed.taskUiId, seed.ideaId, '点子王运行中');
    h.store.tasks.updateSeat(seed.taskUiId, seed.backendId, { runtime: 'idle' });
    await h.startRunningTurn(seed.taskUiId, seed.backendId, '后端大师运行中');

    const delayedPreview = createDeferred<CommandResult<'composer/previewRoute'>>();
    const sent: CommandParams<'composer/send'>[] = [];
    const { client } = wrapKernelClient(h.client, async (m, params, fb) => {
      if (
        m === 'composer/previewRoute' &&
        (params as CommandParams<'composer/previewRoute'>).mentions.some((x) => x.seatId === seed.backendId)
      ) {
        return (await delayedPreview.promise) as CommandResult<typeof m>;
      }
      if (m === 'composer/send') sent.push(params as CommandParams<'composer/send'>);
      return fb();
    });

    const user = userEvent.setup();
    renderWithSwarm(
      client,
      <Composer
        initialDoc={{
          type: 'doc',
          content: [
            {
              type: 'paragraph',
              content: [
                { type: 'mention', attrs: { id: 'seat-t1-idea', label: '点子王' } },
                { type: 'text', text: ' 草稿' },
              ],
            },
          ],
        }}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('steer-mode-badge')).toHaveTextContent('直接插话'));

    await user.click(screen.getByTestId('composer-editor'));
    await user.keyboard('{Control>}a{/Control}{Meta>}a{/Meta}{Backspace}');
    await user.click(screen.getByTestId('composer-add-btn'));
    await user.click(screen.getByRole('menuitem', { name: /提及成员/ }));
    await user.click(within(await screen.findByTestId('mention-popup')).getByRole('option', { name: /后端大师/ }));
    await user.keyboard('立刻插话到 Codex');

    expect(screen.getByTestId('steer-mode-badge')).toHaveTextContent('直接插话');
    await user.click(screen.getByTestId('composer-send-btn'));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.followUpMode).toBe('steer');
    delayedPreview.resolve({ route: { mode: 'direct', seatId: 'seat-t1-backend' as SeatId }, rejections: [] });
  });

  it('switching tasks closes @ popup immediately and dismissing a seat removes it immediately', async () => {
    const delayedB = createDeferred<CommandResult<'task/get'>>();
    const { h, seed, user } = await bootStandardApp({
      withoutPendingItems: true,
      overrideCall: async (method, params, fallback, { seed: s }) => {
        if (method === 'task/get' && (params as CommandParams<'task/get'>).taskId === s.taskSoloId)
          return (await delayedB.promise) as CommandResult<typeof method>;
        return fallback();
      },
    });

    await user.click(screen.getByTestId('composer-add-btn'));
    await user.click(screen.getByRole('menuitem', { name: /提及成员/ }));
    await waitFor(() => expect(screen.getByTestId('mention-popup')).toHaveTextContent('点子王'));

    await act(async () => {
      await h.client.call('seat/dismiss', { taskId: seed.taskUiId, seatId: seed.ideaId, discardUnmergedWork: false });
    });
    await waitFor(() => expect(screen.getByTestId('mention-popup')).not.toHaveTextContent('点子王'));

    await user.click(screen.getByText('快速排查构建缓存问题'));
    await waitFor(() => expect(screen.queryByTestId('mention-popup')).not.toBeInTheDocument());
    delayedB.resolve(await h.client.call('task/get', { taskId: seed.taskSoloId }));
    await screen.findByRole('heading', { name: '快速排查构建缓存问题' });
  });

  it('late send ok does not wipe new typing; timeout retry reuses identical clientMessageId across task switch', async () => {
    const h = createKernelTestHarness();
    await seedStandardWorkspace(h, { withoutPendingItems: true });
    const sendDeferred = createDeferred<CommandResult<'composer/send'>>();
    const { client: w1 } = wrapKernelClient(h.client, async (m, _p, fb) =>
      m === 'composer/send' ? ((await sendDeferred.promise) as CommandResult<typeof m>) : fb(),
    );

    const user = userEvent.setup();
    const { unmount } = renderWithSwarm(
      w1,
      <Composer initialDoc={{ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '第一条消息' }] }] }} />,
    );
    await waitFor(() => expect(screen.getByTestId('composer-editor')).toHaveTextContent('第一条消息'));
    await user.click(screen.getByTestId('composer-send-btn'));
    await user.click(screen.getByTestId('composer-editor'));
    await user.keyboard('第二条补充');
    await act(async () => {
      sendDeferred.resolve({ ok: true, seq: asSeq(99), route: { mode: 'lead', mentions: [] } });
    });
    expect(screen.getByTestId('composer-editor')).toHaveTextContent('第二条补充');
    unmount();

    const seenIds: string[] = [];
    const { client: w2 } = wrapKernelClient(h.client, async (m, params, fb) => {
      if (m === 'composer/send') {
        seenIds.push((params as CommandParams<'composer/send'>).clientMessageId);
        if (seenIds.length === 1) throw new Error('RPC timeout after 30000ms: composer/send');
      }
      return fb();
    });
    render(<App injectedClient={w2} />);
    await screen.findByRole('heading', { name: '打开预览，我要调UI' });
    await user.click(screen.getByTestId('composer-editor'));
    await user.keyboard('跨任务切回幂等测试');
    await user.click(screen.getByTestId('composer-send-btn'));
    await waitFor(() => expect(screen.getByTestId('send-error-banner')).toHaveTextContent('幂等去重'));
    await user.click(screen.getByText('快速排查构建缓存问题'));
    await screen.findByRole('heading', { name: '快速排查构建缓存问题' });
    await user.click(screen.getByText('打开预览，我要调UI'));
    await screen.findByRole('heading', { name: '打开预览，我要调UI' });
    await user.click(screen.getByTestId('composer-send-btn'));
    await waitFor(() => expect(seenIds).toHaveLength(2));
    expect(seenIds[0]).toBe(seenIds[1]);
  });
});
