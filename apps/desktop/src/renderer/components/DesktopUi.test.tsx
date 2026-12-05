import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../App';
import { SwarmProvider } from '../store/SwarmContext';
import { Composer } from './Composer';
import { SeatAvatar } from '../lib/avatars';
import { MarkdownContent } from './MarkdownContent';
import { ComposerTriggerPopups } from './composer/ComposerPopups';
import { createKernelTestHarness, seedStandardWorkspace, wrapKernelClient } from '../test/kernelTestHarness';
import { expandActionDock } from './actionDockTestUtils';

describe('Desktop UI key V1 contracts', () => {
  it('renders honest metrics, omits forbidden Automation/Plugin items, and enforces hard-gate approval rules', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h);
    render(<App injectedClient={h.client} />);

    await screen.findByRole('heading', { name: '打开预览，我要调UI' });
    expect(screen.queryByText('自动化')).not.toBeInTheDocument();
    expect(screen.queryByText('插件')).not.toBeInTheDocument();
    expect(screen.getByTestId('context-headline')).toHaveTextContent('已使用 8%');
    expect(screen.getByTestId('context-detail')).toHaveTextContent('58.2k / 750k');
    expect(screen.getByTestId('token-rate-display')).toHaveTextContent('64 Token/s');

    await expandActionDock();
    const regularCard = await screen.findByTestId(`approval-card-${seed.regularApprovalId}`);
    expect(regularCard).toHaveTextContent('本任务内同类都允许');
    const hardGateCard = screen.getByTestId(`approval-card-${seed.hardGateApprovalId}`);
    expect(hardGateCard).toHaveTextContent('硬门禁');
    expect(hardGateCard).not.toHaveTextContent('本任务内同类都允许');
  });

  it('preserves draft on TOCTOU composer/send rejection, protects IME Enter, and shows live direct vs lead route pills', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    let sendCount = 0;
    const { client: racingClient } = wrapKernelClient(h.client, async (m, _p, fb) => {
      if (m === 'composer/previewRoute') return { route: { mode: 'direct', seatId: seed.ideaId }, rejections: [] } as never;
      if (m === 'composer/send') { sendCount++; return { ok: false, rejections: [{ seatId: seed.ideaId, handle: '点子王', reason: 'dismissed' }] } as never; }
      return fb();
    });

    const user = userEvent.setup();
    const { unmount } = render(
      <SwarmProvider injectedClient={racingClient}>
        <Composer initialDoc={{ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'mention', attrs: { id: seed.ideaId, label: '点子王' } }, { type: 'text', text: ' 优化过渡曲线' }] }] }} />
      </SwarmProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('route-badge')).toHaveTextContent('直达 → @点子王'));
    const editorEl = screen.getByTestId('composer-editor');
    expect(editorEl.querySelector('[data-type="seat-mention"]')).toHaveAttribute('data-invalid', 'false');

    // IME Enter does not submit
    fireEvent.compositionStart(editorEl);
    fireEvent.keyDown(editorEl, { key: 'Enter', keyCode: 229, isComposing: true });
    expect(sendCount).toBe(0);

    await user.click(screen.getByTestId('composer-send-btn'));
    await waitFor(() => {
      expect(sendCount).toBe(1);
      expect(screen.getByTestId('route-badge')).toHaveTextContent('草稿已保留');
      expect(editorEl.querySelector('[data-type="seat-mention"]')).toHaveAttribute('data-invalid', 'true');
    });
    unmount();

    render(
      <SwarmProvider injectedClient={h.client}>
        <Composer initialDoc={{ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'mention', attrs: { id: seed.ideaId, label: '点子王' } }, { type: 'mention', attrs: { id: seed.backendId, label: '后端大师' } }, { type: 'mention', attrs: { id: seed.reviewerId, label: '审查官' } }, { type: 'text', text: ' 协作' }] }] }} />
      </SwarmProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('route-badge')).toHaveTextContent('主控编排（涉及 3 个已雇佣职位）'));
  });

  it('enforces right-panel auto-policy, solo empty mention hint, TopBar Tabs keyboard nav, and approval tray task jump', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h);
    const user = userEvent.setup();
    render(<App injectedClient={h.client} />);

    expect(await screen.findByTestId('context-headline')).toBeInTheDocument();

    // TopBar Tabs keyboard nav + temporary right-panel collapse on Board
    const chatTab = screen.getByRole('tab', { name: '对话' });
    chatTab.focus();
    await user.keyboard('{ArrowRight}');
    const boardTab = screen.getByRole('tab', { name: '看板' });
    await waitFor(() => expect(boardTab).toHaveAttribute('data-state', 'active'));
    expect(screen.getByRole('tabpanel', { name: '看板' }).id).toBe(boardTab.getAttribute('aria-controls'));
    expect(screen.queryByTestId('context-headline')).not.toBeInTheDocument();

    // Switch to solo task: right panel stays collapsed on Chat & @ mention shows empty hint
    const soloRow = screen.getByTestId(`sidebar-task-${seed.taskSoloId}`);
    const soloBtn = within(soloRow).getAllByRole('button')[0]!;
    await user.click(soloBtn);
    await screen.findByRole('heading', { name: '快速排查构建缓存问题' });
    expect(soloBtn).toHaveAttribute('aria-current', 'page');
    expect(within(soloRow).getByRole('button', { name: /重命名任务/ })).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: '对话' }));
    expect(screen.queryByTestId('context-headline')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('composer-add-btn'));
    await user.click(screen.getByRole('menuitem', { name: /提及职位/ }));
    expect(await screen.findByTestId('mention-empty-hint')).toHaveTextContent('本任务尚未雇佣职位');

    // Jump from ApprovalTrayModal while on Board switches to target task Chat view
    await user.click(screen.getByRole('tab', { name: '看板' }));
    await user.click(screen.getByTestId('global-approval-badge'));
    const tray = await screen.findByRole('dialog', { name: /待你处理/ });
    await user.click(within(tray).getAllByRole('button', { name: /切至该任务/ })[0]!);
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '打开预览，我要调UI' })).toBeInTheDocument();
      expect(screen.getByRole('tab', { name: '对话' })).toHaveAttribute('data-state', 'active');
    });

    // Manual close override persists across task switches
    await user.click(screen.getByRole('button', { name: '折叠右侧栏' }));
    await user.click(screen.getByTestId(`sidebar-task-${seed.taskSoloId}`));
    await user.click(screen.getByTestId(`sidebar-task-${seed.taskUiId}`));
    await screen.findByRole('heading', { name: '打开预览，我要调UI' });
    expect(screen.queryByTestId('context-headline')).not.toBeInTheDocument();
  });

  it('Wave 4 regressions: slash popup keyboard activation, 主控 normalization, and 5-tier typography/avatar tokens', async () => {
    const user = userEvent.setup();
    const onExec = vi.fn(async () => {});
    const { container } = render(
      <div>
        <ComposerTriggerPopups
          editor={{} as never} task={null} switchingTask={false} effectiveProjectDir={null}
          mentionPopupOpen={false} scopedCandidates={[]} filteredCandidates={[]}
          fileTrigger={{ open: false, query: '', from: 0, to: 0 }} filesLoading={false} filteredFiles={[]}
          slashTrigger={{ open: true, query: 'hire', from: 1, to: 6 }}
          filteredSlash={[{ name: 'hire', description: '请主理按需规划并提出多人协作招聘方案', source: 'builtin', action: 'prompt' }]}
          selectedIndex={0} onSelectIndex={() => {}} onInsertCandidate={() => {}} onInsertFileEntry={() => {}}
          onExecuteSlashCommand={onExec} onCloseMention={() => {}} onNavigateRoles={() => {}}
        />
        <MarkdownContent content="运行 `test` 命令" inline />
        <SeatAvatar handle="主控" size={32} />
      </div>,
    );

    const opt = screen.getByRole('option', { name: /\/hire/ });
    expect(opt).toHaveTextContent('请主控按需规划并提出多人协作招聘方案');
    opt.focus();
    await user.keyboard('{Enter}');
    expect(onExec).toHaveBeenCalledTimes(1);
    expect(container.querySelector('code')).toHaveClass('text-2xs');
    const avatar = container.querySelector('span[aria-hidden="true"]') as HTMLElement;
    expect(avatar).toHaveClass('text-sm');
    expect(avatar.style.backgroundColor).toContain('var(--avatar-');
  });
});
