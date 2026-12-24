import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { BackendModelList, EngineCapabilities, ModelRef, SeatId } from '@swarmide/shared';
import { App } from '../App';
import { createKernelTestHarness, seedStandardWorkspace, wrapKernelClient } from '../test/kernelTestHarness';
import { OpenDrawerHelper, OpenSearchHelper, makeBoardEvent, makeTaskSummary, renderWithSwarm } from '../test/componentTestHelpers';
import { ModelPicker, resolveBackendFollowUpCapability } from './ModelPicker';
import { MemberWorkCard, summarizeDiffStatBadge } from './timeline/MemberWorkCard';
import { groupTasksByWorkspace, PURE_CHAT_GROUP_KEY } from './Sidebar';
import { SeatDrawer } from './SeatDrawer';
import { SearchModal } from './SearchModal';
import { RolesView } from './RolesView';
import { SettingsView } from './SettingsView';

const SAMPLE_MODEL_LISTS: BackendModelList[] = [
  {
    backend: 'claude-code',
    fetchedAt: 1000,
    error: null,
    models: [{ modelId: 'claude-opus-5-5', label: 'Opus 5.5', efforts: ['low', 'medium', 'high'], isDefault: true }],
  },
  {
    backend: 'codex',
    fetchedAt: 1000,
    error: null,
    models: [{ modelId: 'gpt-6.2-astra', label: 'GPT-6.2 Astra', efforts: ['low', 'medium', 'high'], isDefault: true }],
  },
  {
    backend: 'antigravity',
    fetchedAt: 1000,
    error: null,
    models: [{ modelId: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['medium', 'high'], isDefault: true }],
  },
];

const capBase = {
  streaming: true,
  interrupt: true,
  interruptKillsTools: true,
  compact: 'native' as const,
  resume: true,
  hostApprovals: true,
  mcpInjection: true,
  liveModelSwitch: true,
  backgroundTasks: 'unknown' as const,
};
const SAMPLE_CAPABILITIES: EngineCapabilities[] = [
  {
    ...capBase,
    backend: 'claude-code',
    cliVersion: '2.0.0',
    protocolVersion: null,
    steer: 'native',
    contextUsage: 'reported',
    contextWindow: 'reported',
    quota: 'push',
    readOnlyEnforcement: 'cli',
  },
  {
    ...capBase,
    backend: 'codex',
    cliVersion: '0.5.0',
    protocolVersion: '2',
    steer: 'native',
    interruptKillsTools: false,
    contextUsage: 'reported',
    contextWindow: 'reported',
    quota: 'poll',
    readOnlyEnforcement: 'cli',
  },
  {
    ...capBase,
    backend: 'antigravity',
    cliVersion: '1.5.25',
    protocolVersion: '1',
    steer: 'native',
    contextUsage: 'estimated',
    contextWindow: 'table',
    quota: 'poll',
    readOnlyEnforcement: 'host_only',
  },
];

describe('Work views & navigation: ModelPicker, Sidebar, SeatDrawer, SearchModal, RolesView & SettingsView', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it('ModelPicker collapses AGY tiers, hides 3p Claude, folds extra models, and switches reasoning effort', async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    const modelLists: BackendModelList[] = [
      {
        backend: 'codex',
        fetchedAt: Date.now(),
        error: null,
        models: [
          { modelId: 'gpt-6.2-astra', label: 'GPT-6.2 Astra', efforts: ['low', 'medium', 'high', 'xhigh'], isDefault: true },
          { modelId: 'gpt-5.3-codex', label: 'GPT-5.3 Codex', efforts: ['medium', 'high'], isDefault: false },
          { modelId: 'gpt-5.2-mini', label: 'GPT-5.2 Mini', efforts: ['low'], isDefault: false },
          { modelId: 'gpt-5.1-codex', label: 'GPT-5.1 Codex', efforts: ['medium'], isDefault: false },
        ],
      },
      {
        backend: 'antigravity',
        fetchedAt: Date.now(),
        error: null,
        models: [
          { modelId: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low)', efforts: ['low'], isDefault: false },
          { modelId: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen (Medium)', efforts: ['medium'], isDefault: true },
          { modelId: 'claude-sonnet-4-6-thinking', label: 'AGY 3p Claude', efforts: ['medium'], isDefault: false },
        ],
      },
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

  it('ModelPicker shows plain model versions without steer badges and MemberWorkCard summarizes diff stat cleanly', () => {
    expect(resolveBackendFollowUpCapability('claude-code', SAMPLE_CAPABILITIES).supportsNativeSteer).toBe(true);
    expect(resolveBackendFollowUpCapability('antigravity', SAMPLE_CAPABILITIES).supportsNativeSteer).toBe(true);

    const { rerender, unmount } = render(
      <ModelPicker
        value={{ backend: 'antigravity', modelId: 'gemini-4-neon', effort: 'high' }}
        modelLists={SAMPLE_MODEL_LISTS}
        open
        onOpenChange={() => {}}
        onChange={() => {}}
      />,
    );
    const popover = screen.getByTestId('model-picker-popover');
    expect(popover).not.toHaveTextContent('插话');
    expect(within(popover).getByRole('button', { name: /^Opus 5\.5\s*Claude Code$/ })).toBeInTheDocument();
    rerender(
      <ModelPicker
        value={{ backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' }}
        modelLists={SAMPLE_MODEL_LISTS}
        open
        onOpenChange={() => {}}
        onChange={() => {}}
      />,
    );
    expect(screen.getByTestId('model-picker-trigger')).toHaveTextContent('Opus 5.5');
    expect(within(screen.getByTestId('model-picker-popover')).getByRole('button', { name: /^Opus 5\.5/ })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    unmount();

    const raw = ' a.ts | 25 +-\n 3 files changed, 72 insertions(+), 12 deletions(-)';
    expect(summarizeDiffStatBadge(raw)).toBe('3 文件 +72 -12');
    const ev = makeBoardEvent({
      seq: 960,
      kind: 'review_request',
      from: { kind: 'seat', seatId: 's1' as SeatId },
      body: '提交审查',
      fromSnapshot: { handle: '后端大师', modelId: 'gpt-6.2-astra', backend: 'codex' },
      payload: { diffStat: raw },
    });
    render(
      <MemberWorkCard
        ev={ev}
        senderSeatId={'s1' as SeatId}
        handle="后端大师"
        backend="codex"
        modelId="gpt-6.2-astra"
        runtime="idle"
        diffStat={raw}
        isHighlighted={false}
        onOpenDrawer={() => {}}
      />,
    );
    const badge = screen.getByTestId('member-work-card-diffstat');
    expect(badge).toHaveTextContent('3 文件 +72 -12');
    expect(badge.className).toContain('truncate');
    expect(badge.closest('#board-seq-960')?.className).toContain('overflow-hidden');
  });

  it('Sidebar groups tasks by workspace with collapse, pure-chat bucket, path tooltip, and quick-create', async () => {
    const groups = groupTasksByWorkspace([
      makeTaskSummary('t-a', {
        title: '修复路由',
        projectDir: '/Users/dev/repos/swarmIDE',
        anyRunning: true,
        todoCount: 1,
        updatedAt: 300,
      }),
      makeTaskSummary('t-b', { title: '纯聊讨论', projectDir: null, updatedAt: 400 }),
      makeTaskSummary('t-c', { title: '已结束', status: 'completed', projectDir: '/Users/dev/repos/swarmIDE/' }),
    ]);
    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({ label: 'swarmIDE', anyRunning: true, pendingApprovals: 1 });
    expect(groups[1]).toMatchObject({ key: PURE_CHAT_GROUP_KEY, label: '纯对话' });

    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h);
    await h.client.call('task/create', {
      title: '周末旅行计划纯聊',
      projectDir: null,
      lead: { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'medium' },
      permission: 'auto_edit',
    });
    h.store.tasks.touchTask(seed.taskUiId, Date.now() + 200);

    const user = userEvent.setup();
    render(<App injectedClient={h.client} />);
    const castGroup = await screen.findByTestId('workspace-group-cast');
    expect(within(castGroup).getByTestId('workspace-group-header')).toHaveAttribute('title', '/Users/dev/code/cast');
    expect(screen.getByTestId('workspace-group-pure-chat')).toHaveTextContent('周末旅行计划纯聊');

    await user.click(screen.getByTestId('workspace-toggle-cast'));
    expect(screen.queryByTestId('sidebar-task-task-solo-cache')).not.toBeInTheDocument();
    expect(within(castGroup).getByTestId('workspace-pending-badge')).toHaveTextContent('4');
    await user.click(screen.getByTestId('workspace-toggle-cast'));
    expect(screen.getByTestId('sidebar-task-task-solo-cache')).toBeInTheDocument();

    await user.click(screen.getByTestId('workspace-new-task-cast'));
    await screen.findByRole('heading', { name: '新任务' });
    expect(within(screen.getByRole('main')).getByTitle('/Users/dev/code/cast')).toBeInTheDocument();
    await user.click(screen.getByTestId('workspace-new-task-pure-chat'));
    expect(await screen.findByTestId('draft-pick-dir-btn')).toBeInTheDocument();
  });

  it('SeatDrawer converges to config Sheet, wires interrupt, and restores focus on Escape', async () => {
    const h = createKernelTestHarness();
    await seedStandardWorkspace(h, { withoutPendingItems: true });
    const { client, calls } = wrapKernelClient(h.client);
    const user = userEvent.setup();

    renderWithSwarm(
      client,
      <>
        <OpenDrawerHelper handle="后端大师" />
        <SeatDrawer />
      </>,
    );
    const openBtn = await screen.findByTestId('open-drawer-helper');
    await waitFor(() => expect(openBtn).toBeEnabled());
    openBtn.focus();
    await user.keyboard('{Enter}');

    const drawer = await screen.findByTestId('seat-drawer');
    expect(within(drawer).getByText('@后端大师')).toBeInTheDocument();
    for (const id of ['seat-drawer-charter', 'seat-drawer-config', 'task-allowlist']) {
      expect(within(drawer).getByTestId(id)).toBeInTheDocument();
    }
    expect(within(drawer).queryByTestId('seat-drawer-live-stream')).not.toBeInTheDocument();
    expect(within(drawer).getByTestId('seat-drawer-compact-btn')).toBeDisabled();

    await user.click(within(drawer).getByTestId('seat-drawer-interrupt-btn'));
    await waitFor(() => expect(calls.some((c) => c.method === 'session/interrupt')).toBe(true));

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByTestId('seat-drawer')).not.toBeInTheDocument());
    expect(document.activeElement).toBe(openBtn);
  });

  it('RolesView & SettingsView render clean layouts with collapsed Developer Diagnostics', async () => {
    const h = createKernelTestHarness({ capabilities: { antigravity: { readOnlyEnforcement: 'none' } } });
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    await h.orch.handleMcpTool({ taskId: seed.taskUiId, seatId: seed.backendId, role: 'member' }, 'report_done', {
      summary: '已完成实现与自测',
    });
    const user = userEvent.setup();

    const { unmount } = renderWithSwarm(h.client, <RolesView />);
    const rows = await screen.findAllByTestId('scorecard-codex::gpt-6.2-astra');
    // One table for every model, so they can be compared: a single header row, models grouped by the job they did.
    expect(within(screen.getByTestId('roles-model-scorecards')).getAllByRole('columnheader', { name: '执行段' })).toHaveLength(1);
    expect(rows.some((row) => row.textContent!.includes('暂无首审'))).toBe(true);
    expect(rows[0]!.closest('tbody')).toHaveTextContent('实现');
    expect(screen.queryByText('实测记录')).not.toBeInTheDocument();
    expect(screen.queryByTestId('quota-card-codex')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /刷新额度/ })).not.toBeInTheDocument();
    expect(await screen.findByTestId('roles-active-seats')).toHaveTextContent('主控');
    expect(screen.queryByText(/主理/)).not.toBeInTheDocument();
    unmount();

    renderWithSwarm(h.client, <SettingsView />);
    expect(await screen.findByTestId('settings-quota-section')).toBeInTheDocument();
    expect(screen.getByTestId('quota-card-codex')).toBeInTheDocument();
    expect(screen.queryByText('无只读保障')).not.toBeInTheDocument();
    await user.click(screen.getByTestId('settings-nav-diagnostics'));
    expect(await screen.findByText('无只读保障')).toBeInTheDocument();
  });

  it('SearchModal supports ArrowDown/Enter, protects IME composition, and ignores Enter while searching', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    const { client } = wrapKernelClient(h.client, async (m, params, fb) => {
      if (m === 'search/query') {
        const q = (params as { query: string }).query;
        if (q === '新') return new Promise(() => undefined) as never;
        return [
          { taskId: seed.taskUiId, title: '第一条命中', seq: 1 as never, snippet: '片段一' },
          { taskId: seed.taskSoloId, title: '第二条命中', seq: 2 as never, snippet: '片段二' },
        ] as never;
      }
      return fb();
    });

    const user = userEvent.setup();
    renderWithSwarm(
      client,
      <>
        <OpenSearchHelper />
        <SearchModal />
      </>,
    );
    await user.click(screen.getByTestId('open-search-helper'));
    const input = await screen.findByPlaceholderText(/搜索任务标题/);
    // Nothing typed yet: the latest tasks are one key away.
    expect(await screen.findByRole('listbox', { name: '最近的任务' })).toBeInTheDocument();
    expect(input).toHaveAttribute('aria-activedescendant', 'search-hit-0');
    await user.type(input, '命中');

    await screen.findByRole('listbox', { name: '搜索结果' });
    const options = await screen.findAllByRole('option');
    expect(options).toHaveLength(2);
    expect(screen.getByRole('group', { name: '第一条命中' })).toContainElement(options[0]!);
    expect(options[0]).toHaveAttribute('aria-selected', 'true');

    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: 'ArrowDown', isComposing: true });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(options[0]).toHaveAttribute('aria-selected', 'true');
    fireEvent.compositionEnd(input);

    await user.clear(input);
    await user.type(input, '新');
    expect(await screen.findByText('检索中…')).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByRole('dialog', { name: '全局搜索' })).toBeInTheDocument();

    await user.clear(input);
    await user.type(input, '命中');
    await screen.findByRole('listbox', { name: '搜索结果' });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input).toHaveAttribute('aria-activedescendant', 'search-hit-1');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '全局搜索' })).not.toBeInTheDocument());
  });

  it('SettingsView renders readOnlyEnforcement="none" honestly as 无只读保障', async () => {
    const h = createKernelTestHarness({ capabilities: { antigravity: { readOnlyEnforcement: 'none' } } });
    await seedStandardWorkspace(h, { withoutPendingItems: true });
    const user = userEvent.setup();
    render(<App injectedClient={h.client} />);
    await screen.findByRole('heading', { name: '打开预览，我要调UI' });
    await user.click(screen.getByRole('button', { name: '设置' }));
    const diag = screen.queryByTestId('settings-nav-diagnostics');
    if (diag) await user.click(diag);
    expect(await screen.findByText('无只读保障')).toBeInTheDocument();
    expect(screen.queryByText('只读由宿主保证')).not.toBeInTheDocument();
  });
});
