import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  EXPERIENCE_LIMITS,
  type BoardSeq,
  type ExperienceCleanupResult,
  type ExperienceEntry,
  type ExperienceListResult,
  type KernelClient,
  type SeatId,
  type TaskId,
} from '@swarmide/shared';
import type { SwarmDesktopApi } from '../../shared/desktopApi';
import { createTempDir, wrapKernelClient } from '../test/kernelTestHarness';
import { RolesView } from './RolesView';
import { SeatDrawer } from './SeatDrawer';
import { TimelineView } from './TimelineView';
import {
  OpenDrawerHelper,
  interceptClient,
  openSeatDrawer,
  openWorkspaceExpTab,
  renderWithSwarm,
  scopeIds,
  setupExpTask,
} from '../test/componentTestHelpers';

const originalSwarmDesktop = window.swarmDesktop;
afterEach(() => {
  window.swarmDesktop = originalSwarmDesktop;
});

function createExp(
  client: KernelClient,
  projectDir: string,
  title: string,
  detail: string,
  over: Record<string, unknown> & { scope: 'seat' | 'shared'; category: 'pitfall' | 'convention' | 'playbook' | 'preference' },
) {
  return client.call('experience/create', { projectDir: projectDir as never, title, detail, ...over } as never);
}

describe('ExperienceUi: SeatDrawer project experience section', () => {
  it('asks before resetting a member, and counts pending entries apart from expired ones', async () => {
    const { h, repoDir, created, leadSeat } = await setupExpTask('重置确认');
    const own = { scope: 'seat' as const, category: 'pitfall' as const, seatHandle: leadSeat.handle, sourceTaskId: created.task.id };
    await createExp(h.client, repoDir!, '生效的经验', '内容一', own);
    const waiting = await createExp(h.client, repoDir!, '等确认的经验', '内容二', own);
    const { client, calls } = wrapKernelClient(h.client, async (m, _p, fb) => {
      const res = await fb();
      if (m !== 'experience/list') return res;
      const list = res as unknown as { entries: ExperienceEntry[] };
      return { ...list, entries: list.entries.map((e) => (e.id === waiting.id ? { ...e, status: 'pending' } : e)) } as never;
    });
    const user = userEvent.setup();
    renderWithSwarm(
      client,
      <>
        <OpenDrawerHelper handle={leadSeat.handle} />
        <SeatDrawer />
      </>,
    );
    const drawer = await openSeatDrawer(user);
    const section = await within(drawer).findByTestId('seat-drawer-experience');
    await waitFor(() => expect(section).toHaveTextContent('1 条生效，1 条待确认'));

    const resets = () => calls.filter((c) => c.method === 'session/reset');
    await user.click(within(drawer).getByTestId('seat-drawer-reset-btn'));
    expect(within(drawer).getByRole('group', { name: '确认重置上下文' })).toHaveTextContent('不能撤销');
    await user.click(within(drawer).getByRole('button', { name: '取消' }));
    expect(resets()).toHaveLength(0);

    await user.click(within(drawer).getByTestId('seat-drawer-reset-btn'));
    await user.click(within(drawer).getByTestId('seat-drawer-reset-confirm'));
    await waitFor(() => expect(resets()).toHaveLength(1));
  });

  it('supports create (with limit validation), edit, pin, expire/restore, and delete', async () => {
    const { h, repoDir, created, leadSeat } = await setupExpTask('前端重构任务');
    const seeded = await createExp(h.client, repoDir!, '先跑类型检查再提审', '修改共享组件后务必执行 npm run typecheck 避免漏改引用。', {
      scope: 'seat',
      seatHandle: leadSeat.handle,
      category: 'pitfall',
      paths: ['apps/desktop/src/renderer'],
      pinned: false,
      sourceTaskId: created.task.id,
      sourceSeatHandle: leadSeat.handle,
    });

    const user = userEvent.setup();
    renderWithSwarm(
      h.client,
      <>
        <OpenDrawerHelper handle={leadSeat.handle} />
        <SeatDrawer />
      </>,
    );
    const drawer = await openSeatDrawer(user);
    const expSection = await within(drawer).findByTestId('seat-drawer-experience');
    const exp = scopeIds(expSection);

    const seededCard = await exp.find(`experience-entry-${seeded.id}`);
    expect(within(seededCard).getByText('先跑类型检查再提审')).toBeInTheDocument();
    expect(within(seededCard).getByText('踩坑教训')).toBeInTheDocument();
    expect(within(seededCard).getByText('apps/desktop/src/renderer')).toBeInTheDocument();

    await user.click(exp.get('seat-exp-add-btn'));
    const form = scopeIds(await screen.findByTestId('experience-form-dialog'));
    await user.type(form.get('exp-form-title'), '超'.repeat(EXPERIENCE_LIMITS.TITLE_MAX_LEN + 2));
    await user.type(form.get('exp-form-detail'), '详细内容说明');
    await user.click(form.get('exp-form-submit'));
    expect(await form.find('exp-form-error')).toHaveTextContent(`标题不能超过 ${EXPERIENCE_LIMITS.TITLE_MAX_LEN} 字`);

    await user.clear(form.get('exp-form-title'));
    await user.type(form.get('exp-form-title'), '优先复用 shadcn 原语');
    await user.click(form.get('exp-form-cat-convention'));
    await user.type(form.get('exp-form-paths'), 'apps/desktop/src/renderer/components/ui');
    await user.click(form.get('exp-form-submit'));
    await waitFor(() => expect(screen.queryByTestId('experience-form-dialog')).not.toBeInTheDocument());
    expect(await within(expSection).findByText('优先复用 shadcn 原语')).toBeInTheDocument();

    await user.click(within(seededCard).getByTestId(`exp-pin-${seeded.id}`));
    await waitFor(() => {
      const c = exp.get(`experience-entry-${seeded.id}`);
      expect(c).toHaveAttribute('data-pinned', 'true');
      expect(within(c).getByTestId('exp-badge-pinned')).toBeInTheDocument();
    });

    await user.click(exp.get(`exp-edit-${seeded.id}`));
    const edit = scopeIds(await screen.findByTestId('experience-form-dialog'));
    await user.clear(edit.get('exp-form-title'));
    await user.type(edit.get('exp-form-title'), '先跑全量类型检查再提审');
    await user.click(edit.get('exp-form-submit'));
    await waitFor(() => expect(within(expSection).getByText('先跑全量类型检查再提审')).toBeInTheDocument());

    await user.click(exp.get(`exp-status-${seeded.id}`));
    await waitFor(() => {
      const c = exp.get(`experience-entry-${seeded.id}`);
      expect(c).toHaveAttribute('data-status', 'expired');
      expect(within(c).getByTestId('exp-badge-expired')).toBeInTheDocument();
    });
    await user.click(exp.get(`exp-status-${seeded.id}`));
    await waitFor(() => expect(exp.get(`experience-entry-${seeded.id}`)).toHaveAttribute('data-status', 'active'));

    await user.click(exp.get(`exp-delete-${seeded.id}`));
    await user.click(exp.get(`exp-confirm-delete-${seeded.id}`));
    await waitFor(() => expect(exp.query(`experience-entry-${seeded.id}`)).not.toBeInTheDocument());
  });

  it('degrades gracefully in solo chat (projectDir === null) and shows over-threshold alert when exceeded', async () => {
    const solo = await setupExpTask('纯单聊会话', null);
    const user = userEvent.setup();
    const { unmount } = renderWithSwarm(
      solo.h.client,
      <>
        <OpenDrawerHelper handle={solo.leadSeat.handle} />
        <SeatDrawer />
      </>,
    );
    const drawer1 = scopeIds(await openSeatDrawer(user));
    expect(await drawer1.find('seat-exp-no-workspace')).toHaveTextContent('当前为纯对话模式，未绑定项目目录');
    expect(drawer1.query('seat-exp-add-btn')).not.toBeInTheDocument();
    unmount();

    const { h, leadSeat } = await setupExpTask('超阈值提示测试');
    const client = interceptClient(h.client, {
      'experience/list': async (_p, next): Promise<ExperienceListResult> => ({
        ...(await next()),
        overThreshold: [{ scope: 'seat', seatHandle: leadSeat.handle, activeCount: 43, threshold: 40 }],
      }),
    });
    renderWithSwarm(
      client,
      <>
        <OpenDrawerHelper handle={leadSeat.handle} />
        <SeatDrawer />
      </>,
    );
    const drawer2 = scopeIds(await openSeatDrawer(user));
    const alert = await drawer2.find('seat-exp-over-threshold');
    expect(alert).toHaveTextContent('43');
    expect(alert).toHaveTextContent('40');
    await user.click(within(alert).getByTestId('seat-exp-cleanup-btn'));
    expect(await screen.findByTestId('experience-cleanup-dialog')).toBeInTheDocument();
  });
});

describe('ExperienceUi: RolesView Workspace Experience tab (P1 + P2)', () => {
  it('lets a maintainer approve or reject a submitted directory experience', async () => {
    const { h, created, leadSeat } = await setupExpTask('目录经验审批');
    const actor = { taskId: created.task.id, seatId: leadSeat.id, role: 'lead' as const };
    const propose = async (title: string, paths: string[]) => {
      const result = (await h.orch.handleMcpTool(actor, 'experience_record', {
        action: 'create',
        scope: 'shared',
        category: 'convention',
        title,
        detail: '提交维护者确认。',
        paths,
      })) as { entry: ExperienceEntry };
      return result.entry;
    };
    const entry = await propose('内核目录约定', ['packages/kernel']);
    const rejected = await propose('渲染组件目录约定', ['apps/desktop']);

    const user = userEvent.setup();
    renderWithSwarm(h.client, <RolesView />);
    const tab = scopeIds(await openWorkspaceExpTab(user));
    const card = await tab.find(`experience-entry-${entry.id}`);
    expect(card).toHaveTextContent('待确认');
    await user.click(within(card).getByRole('button', { name: '批准生效' }));
    await waitFor(() => expect(tab.get(`experience-entry-${entry.id}`)).toHaveAttribute('data-status', 'active'));
    await user.click(within(tab.get(`experience-entry-${rejected.id}`)).getByRole('button', { name: '驳回' }));
    await user.click(tab.get(`exp-confirm-delete-${rejected.id}`));
    await waitFor(() => expect(tab.query(`experience-entry-${rejected.id}`)).not.toBeInTheDocument());
  });

  it('filters by scope/status/category/keyword, promotes seat entry to shared, and opens mirror dir with fallback', async () => {
    const { h, repoDir } = await setupExpTask('工作区经验管理');
    const sharedEntry = await createExp(h.client, repoDir!, '统一使用 Vitest 跑前端单测', '所有桌面端测试统一使用 vitest。', {
      scope: 'shared',
      category: 'convention',
      paths: ['apps/desktop/vitest.config.ts'],
    });
    const seatEntry = await createExp(h.client, repoDir!, 'SQLite WAL 模式注意锁冲突', '并发写入需保持短事务。', {
      scope: 'seat',
      seatHandle: '已离任架构师',
      category: 'pitfall',
    });
    const expiredEntry = await createExp(h.client, repoDir!, '旧版构建脚本步骤', '已废弃。', { scope: 'shared', category: 'playbook' });
    await h.client.call('experience/setStatus', { id: expiredEntry.id, status: 'expired' });

    const openInFinder = vi.fn(async (_p: string) => ({ ok: true }));
    window.swarmDesktop = { openInFinder } as unknown as SwarmDesktopApi;

    const user = userEvent.setup();
    renderWithSwarm(h.client, <RolesView />);
    const tab = scopeIds(await openWorkspaceExpTab(user));

    expect(await tab.find(`experience-entry-${sharedEntry.id}`)).toBeInTheDocument();
    expect(tab.get('exp-filter-scope-seat-已离任架构师')).toHaveTextContent('(历史)');

    for (const [clickId, resetId, shownId, hiddenId] of [
      ['exp-filter-scope-shared', 'exp-filter-scope-all', sharedEntry.id, seatEntry.id],
      ['exp-filter-status-expired', 'exp-filter-status-all', expiredEntry.id, sharedEntry.id],
      ['exp-filter-cat-pitfall', 'exp-filter-cat-all', seatEntry.id, sharedEntry.id],
    ] as const) {
      await user.click(tab.get(clickId));
      expect(tab.get(`experience-entry-${shownId}`)).toBeInTheDocument();
      expect(tab.query(`experience-entry-${hiddenId}`)).not.toBeInTheDocument();
      await user.click(tab.get(resetId));
    }

    await user.type(tab.get('workspace-exp-search'), 'Vitest');
    expect(tab.get(`experience-entry-${sharedEntry.id}`)).toBeInTheDocument();
    expect(tab.query(`experience-entry-${seatEntry.id}`)).not.toBeInTheDocument();

    await user.clear(tab.get('workspace-exp-search'));
    await user.click(tab.get(`exp-promote-${seatEntry.id}`));
    await waitFor(() => {
      const promoted = tab.get(`experience-entry-${seatEntry.id}`);
      expect(within(promoted).getByText('工作区公共')).toBeInTheDocument();
      expect(within(promoted).queryByTestId(`exp-promote-${seatEntry.id}`)).not.toBeInTheDocument();
    });

    await user.click(tab.get('workspace-exp-more-btn'));
    await user.click(await screen.findByTestId('workspace-exp-open-mirror-btn'));
    await waitFor(() => expect(openInFinder).toHaveBeenCalledTimes(1));
    window.swarmDesktop = undefined;
    await user.click(tab.get('workspace-exp-more-btn'));
    await user.click(await screen.findByTestId('workspace-exp-open-mirror-btn'));
    expect(await tab.find('workspace-exp-mirror-notice')).toHaveTextContent('当前运行环境不支持直接打开本地目录');
  });

  it('runs P2 cleanup preview/execute and on-demand export with error display', async () => {
    const { h, repoDir } = await setupExpTask('P2 整理与导出测试');
    await createExp(h.client, repoDir!, '导出测试条目', '验证按需导出。', { scope: 'shared', category: 'convention' });

    const mockPreview: ExperienceCleanupResult = {
      projectDir: repoDir!,
      dryRun: true,
      mergedCount: 1,
      prunedExpiredCount: 2,
      protectedPinnedCount: 3,
      actions: [
        {
          kind: 'merge_duplicate',
          keepId: 'exp_keep' as never,
          keepTitle: '保留条目 A',
          removeIds: ['exp_dup' as never],
          removeTitles: ['重复条目 A2'],
          reason: '标题相似',
        },
        {
          kind: 'prune_expired',
          keepId: null,
          keepTitle: null,
          removeIds: ['exp_old1' as never, 'exp_old2' as never],
          removeTitles: ['过期条目 1', '过期条目 2'],
          reason: '已过期',
        },
      ],
    };
    const client = interceptClient(h.client, {
      'experience/cleanup': async (params) => ({ ...mockPreview, dryRun: Boolean(params.dryRun) }),
    });
    const spy = vi.spyOn(client, 'call');

    const user = userEvent.setup();
    renderWithSwarm(client, <RolesView />);
    const tab = scopeIds(await openWorkspaceExpTab(user));

    await user.click(tab.get('workspace-exp-more-btn'));
    await user.click(await screen.findByTestId('workspace-exp-cleanup-btn'));
    const cdlgEl = await screen.findByTestId('experience-cleanup-dialog');
    const cdlg = scopeIds(cdlgEl);
    const stats = await cdlg.find('exp-cleanup-stats');
    expect(stats).toHaveTextContent('待合并重复');
    expect(stats).toHaveTextContent('受保护置顶');
    expect(cdlg.get('exp-cleanup-actions')).toHaveTextContent('过期条目 1、过期条目 2');
    expect(spy.mock.calls.some(([m, p]) => m === 'experience/cleanup' && (p as { dryRun?: boolean }).dryRun === true)).toBe(true);
    expect(spy.mock.calls.some(([m, p]) => m === 'experience/cleanup' && (p as { dryRun?: boolean }).dryRun === false)).toBe(false);

    await user.click(cdlg.get('exp-cleanup-confirm'));
    expect(await cdlg.find('exp-cleanup-done')).toHaveTextContent('整理已完成');
    await user.click(within(cdlgEl).getByRole('button', { name: '关闭' }));

    await user.click(tab.get('workspace-exp-more-btn'));
    await user.click(await screen.findByTestId('workspace-exp-export-btn'));
    const edlg = scopeIds(await screen.findByTestId('experience-export-dialog'));
    const input = edlg.get('exp-export-subdir-input') as HTMLInputElement;
    expect(input.value).toBe('.swarmide/experience');
    await user.click(edlg.get('exp-export-submit'));
    expect(await edlg.find('exp-export-result')).toHaveTextContent('导出成功');

    await user.clear(input);
    await user.type(input, '../escape-dir');
    await user.click(edlg.get('exp-export-submit'));
    expect(await edlg.find('exp-export-error')).toBeInTheDocument();
  });
});

describe('ExperienceUi: TimelineView lightweight notice & one-click undo', () => {
  it('renders collapsible row, expands details, opens drawer, supports undo, disabled undone state, and conflict error', async () => {
    const { h, repoDir, created, leadSeat } = await setupExpTask('时间线经验提示测试');
    const taskId = created.task.id as TaskId;
    const entry1 = await createExp(h.client, repoDir!, '记得检查弹窗焦点恢复', '关闭抽屉后应把焦点归还给触发按钮。', {
      scope: 'seat',
      seatHandle: leadSeat.handle,
      category: 'pitfall',
    });
    const now = Date.now();
    const basePayload = { projectDir: repoDir!, actorSeatId: leadSeat.id as SeatId, actorHandle: leadSeat.handle };
    const appendRecorded = (offset: number, body: string, extra: Record<string, unknown>) =>
      h.store.board.appendEvent({
        taskId,
        kind: 'system',
        from: { kind: 'kernel' },
        body,
        createdAt: now + offset,
        payload: { ...basePayload, type: 'experience_recorded', ...extra },
      });
    const ev1 = appendRecorded(0, '新增经验', {
      action: 'created',
      entryId: entry1.id,
      scope: 'seat',
      seatHandle: leadSeat.handle,
      category: 'pitfall',
      title: entry1.title,
    });
    const ev2 = appendRecorded(1, '已撤销', {
      action: 'updated',
      entryId: 'exp_undone',
      scope: 'shared',
      seatHandle: null,
      category: 'convention',
      title: '已撤销的历史条目',
      undone: true,
      undoneAt: now + 2,
    });
    const ev3 = appendRecorded(3, '冲突条目', {
      action: 'updated',
      entryId: 'exp_conflict',
      scope: 'seat',
      seatHandle: leadSeat.handle,
      category: 'playbook',
      title: '后续已被修改的条目',
    });

    let undoCount = 0;
    const client = interceptClient(h.client, {
      'experience/undo': async (params) => {
        if (params.seq === (ev1.seq as BoardSeq)) {
          undoCount++;
          return { ok: true, undone: true, entryId: entry1.id, action: 'deleted', entry: null, seq: params.seq };
        }
        if (params.seq === (ev3.seq as BoardSeq)) throw new Error('该经验条目在此次记录后已被修改，无法直接撤销');
        return { ok: true, undone: false, entryId: entry1.id, action: 'already_undone', entry: null, seq: params.seq };
      },
    });

    const user = userEvent.setup();
    renderWithSwarm(
      client,
      <>
        <TimelineView />
        <SeatDrawer />
      </>,
    );

    const toggle1 = await screen.findByTestId(`exp-notice-toggle-${ev1.seq}`);
    expect(toggle1).toHaveTextContent('记得检查弹窗焦点恢复');
    expect(screen.queryByTestId(`exp-notice-details-${ev1.seq}`)).not.toBeInTheDocument();

    await user.click(toggle1);
    const details1 = await screen.findByTestId(`exp-notice-details-${ev1.seq}`);
    expect(details1).toHaveTextContent('关闭抽屉后应把焦点归还给触发按钮。');
    await user.click(within(details1).getByTestId(`exp-notice-open-drawer-${ev1.seq}`));
    expect(await screen.findByTestId('seat-drawer')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '关闭成员配置面板' }));
    await waitFor(() => expect(screen.queryByTestId('seat-drawer')).not.toBeInTheDocument());

    await user.click(screen.getByTestId(`exp-notice-undo-${ev1.seq}`));
    await waitFor(() => {
      expect(screen.getByTestId(`exp-notice-undo-${ev1.seq}`)).toHaveTextContent('已撤销');
      expect(screen.getByTestId(`exp-notice-undo-${ev1.seq}`)).toBeDisabled();
    });
    expect(undoCount).toBe(1);
    expect(screen.getByTestId(`exp-notice-undo-${ev2.seq}`)).toBeDisabled();

    await user.click(screen.getByTestId(`exp-notice-undo-${ev3.seq}`));
    expect(await screen.findByTestId(`exp-notice-error-${ev3.seq}`)).toHaveTextContent('该经验条目在此次记录后已被修改，无法直接撤销');
  });

  it('opens the private owner drawer when lead records on a member behalf and isolates drawer queries by memberId across handle reuse', async () => {
    const { h, repoDir, created, leadSeat } = await setupExpTask('私有经验归属与复名隔离测试');
    const taskId = created.task.id as TaskId;
    await h.orch.setSeatPermission(taskId, leadSeat.id as SeatId, 'full_access', true);
    const leadCtx = { taskId, seatId: leadSeat.id as SeatId, role: 'lead' as const };
    const {
      seats: [memberA],
    } = (await h.orch.handleMcpTool(leadCtx, 'propose_staffing', {
      rows: [
        {
          handle: '前端专员',
          access: 'read',
          permission: 'read_only',
          model: { backend: 'codex', modelId: 'gpt-5', effort: null },
          charter: { responsibility: '前端排查', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
          checks: [],
        },
      ],
    })) as { seats: Array<{ id: SeatId; handle: string }> };

    // Lead records a private experience on behalf of memberA.
    const rec = (await h.orch.handleMcpTool(leadCtx, 'experience_record', {
      action: 'create',
      scope: 'seat',
      seatHandle: '前端专员',
      category: 'pitfall',
      title: '仅属于旧前端专员的私有条目',
      detail: '详细内容。',
    })) as { boardSeq: BoardSeq };

    const user = userEvent.setup();
    const { unmount } = renderWithSwarm(
      h.client,
      <>
        <TimelineView />
        <SeatDrawer />
      </>,
    );
    await user.click(await screen.findByTestId(`exp-notice-toggle-${rec.boardSeq}`));
    const openBtn = await screen.findByTestId(`exp-notice-open-drawer-${rec.boardSeq}`);
    expect(openBtn).toHaveTextContent('查看 @前端专员 成员经验');
    await user.click(openBtn);
    const drawer = await screen.findByTestId('seat-drawer');
    expect(drawer).toHaveTextContent('@前端专员');
    expect(await within(drawer).findByText('仅属于旧前端专员的私有条目')).toBeInTheDocument();
    unmount();

    // Retire memberA and hire a new permanent memberB reusing handle '前端专员'.
    await h.orch.dismissSeat(taskId, memberA!.id, false);
    const {
      seats: [memberB],
    } = (await h.orch.handleMcpTool(leadCtx, 'propose_staffing', {
      rows: [
        {
          handle: '前端专员',
          access: 'read',
          permission: 'read_only',
          model: { backend: 'codex', modelId: 'gpt-5', effort: null },
          charter: { responsibility: '新前端排查', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
          checks: [],
        },
      ],
    })) as { seats: Array<{ id: SeatId; handle: string }> };
    const freshB = h.store.tasks.getSeat(taskId, memberB!.id)!;

    // Notice for retired memberA must NOT open memberB's drawer, and memberB's own drawer must NOT list memberA's private entry.
    renderWithSwarm(
      h.client,
      <>
        <TimelineView />
        <SeatDrawer />
      </>,
    );
    await user.click(await screen.findByTestId(`exp-notice-toggle-${rec.boardSeq}`));
    expect(screen.queryByTestId(`exp-notice-open-drawer-${rec.boardSeq}`)).not.toBeInTheDocument();
    const listedForB = await h.client.call('experience/list', {
      projectDir: repoDir!,
      scope: 'seat',
      memberId: freshB.memberId!,
      status: 'all',
    });
    expect(listedForB.entries).toHaveLength(0);
  });
});

describe('ExperienceUi: TimelineView recalled-experience strip', () => {
  it('collapses by default, expands with details / match badges / fallback fetch, and marks entries expired with success and failure feedback', async () => {
    const { h, repoDir, created, leadSeat } = await setupExpTask('时间线经验召回测试');
    const taskId = created.task.id as TaskId;
    const shared = await createExp(h.client, repoDir!, '切换工作区先校验请求序号', '异步返回可能晚于切换，必须丢弃过期响应。', {
      scope: 'shared',
      category: 'pitfall',
      paths: ['apps/desktop/src/renderer/store'],
    });
    const seatEntry = await createExp(h.client, repoDir!, '提审前跑 typecheck', '修改共享组件后先跑类型检查。', {
      scope: 'seat',
      seatHandle: leadSeat.handle,
      category: 'playbook',
    });
    const foreign = await createExp(
      h.client,
      createTempDir('swarmide-exp-other-'),
      '另一目录继承的经验',
      '通过 experience/get 兜底拉取。',
      { scope: 'shared', category: 'convention' },
    );
    const alreadyExpired = await createExp(h.client, repoDir!, '已过期的偏好', '旧偏好。', { scope: 'shared', category: 'preference' });
    await h.client.call('experience/setStatus', { id: alreadyExpired.id, status: 'expired' });

    const items = [
      { id: shared.id, scope: 'shared', seatHandle: null, category: 'pitfall', title: shared.title, matchedBy: 'path' },
      { id: seatEntry.id, scope: 'seat', seatHandle: leadSeat.handle, category: 'playbook', title: seatEntry.title, matchedBy: 'fts' },
      { id: foreign.id, scope: 'shared', seatHandle: null, category: 'convention', title: foreign.title, matchedBy: 'fts' },
      { id: alreadyExpired.id, scope: 'shared', seatHandle: null, category: 'preference', title: alreadyExpired.title, matchedBy: 'path' },
      { id: 'exp_gone', scope: 'shared', seatHandle: null, category: 'pitfall', title: '已删除的经验', matchedBy: 'fts' },
    ];
    const ev = h.store.board.appendEvent({
      taskId,
      kind: 'system',
      from: { kind: 'kernel' },
      body: `已为 @${leadSeat.handle} 主动召回 ${items.length} 条工作区经验`,
      createdAt: Date.now(),
      payload: {
        type: 'experience_recalled',
        projectDir: repoDir!,
        seatId: leadSeat.id as SeatId,
        seatHandle: leadSeat.handle,
        turnId: null,
        entries: items,
      },
    });

    const getCalls: string[] = [];
    let failForeignOnce = true;
    const client = interceptClient(h.client, {
      'experience/get': async (params, next) => {
        getCalls.push(params.id);
        if (params.id === foreign.id && failForeignOnce) {
          failForeignOnce = false;
          throw new Error('内核暂时繁忙');
        }
        return next();
      },
      'experience/setStatus': async (params, next) => {
        if (params.id === seatEntry.id) throw new Error('该经验已被其他岗位修改，请刷新后重试');
        return next();
      },
    });

    const user = userEvent.setup();
    renderWithSwarm(client, <TimelineView />);

    const toggle = await screen.findByTestId(`exp-recall-toggle-${ev.seq}`);
    expect(toggle).toHaveTextContent(`@${leadSeat.handle} 命中 5 条经验`);
    expect(toggle).toHaveTextContent('切换工作区先校验请求序号');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId(`exp-recall-details-${ev.seq}`)).not.toBeInTheDocument();
    expect(document.getElementById(`board-seq-${ev.seq}`)).toBe(screen.getByTestId('experience-recalled-row'));

    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    let det = scopeIds(await screen.findByTestId(`exp-recall-details-${ev.seq}`));
    const sharedItem = det.get(`exp-recall-item-${shared.id}`);
    expect(sharedItem).toHaveTextContent('踩坑教训');
    expect(sharedItem).toHaveTextContent('公共');
    expect(within(sharedItem).getByTestId(`exp-recall-matched-${shared.id}`)).toHaveTextContent('路径匹配');
    expect(await within(sharedItem).findByText('异步返回可能晚于切换，必须丢弃过期响应。')).toBeInTheDocument();
    expect(within(sharedItem).getByText('apps/desktop/src/renderer/store')).toBeInTheDocument();
    const seatItem = det.get(`exp-recall-item-${seatEntry.id}`);
    expect(seatItem).toHaveTextContent(`成员 @${leadSeat.handle}`);
    expect(within(seatItem).getByTestId(`exp-recall-matched-${seatEntry.id}`)).toHaveTextContent('关键词匹配');

    expect(await det.find(`exp-recall-unavailable-${foreign.id}`)).toHaveTextContent('内核暂时繁忙');
    await user.click(toggle);
    await user.click(toggle);
    const detEl2 = await screen.findByTestId(`exp-recall-details-${ev.seq}`);
    det = scopeIds(detEl2);
    expect(await within(detEl2).findByText('通过 experience/get 兜底拉取。')).toBeInTheDocument();
    expect(getCalls.filter((id) => id === foreign.id).length).toBeGreaterThanOrEqual(2);
    expect(await det.find('exp-recall-unavailable-exp_gone')).toBeInTheDocument();
    expect(det.query('exp-recall-expire-exp_gone')).not.toBeInTheDocument();

    await waitFor(() => expect(det.get(`exp-recall-expire-${alreadyExpired.id}`)).toBeDisabled());
    expect(det.get(`exp-recall-expired-${alreadyExpired.id}`)).toHaveTextContent('已过期');

    const expireBtn = det.get(`exp-recall-expire-${shared.id}`);
    await waitFor(() => expect(expireBtn).toBeEnabled());
    await user.click(expireBtn);
    await waitFor(() => {
      expect(det.get(`exp-recall-expire-${shared.id}`)).toHaveTextContent('已过期');
      expect(det.get(`exp-recall-expire-${shared.id}`)).toBeDisabled();
    });
    expect(det.get(`exp-recall-item-${shared.id}`)).toHaveAttribute('data-status', 'expired');
    expect((await h.client.call('experience/get', { id: shared.id })).status).toBe('expired');

    await waitFor(() => expect(det.get(`exp-recall-expire-${seatEntry.id}`)).toBeEnabled());
    await user.click(det.get(`exp-recall-expire-${seatEntry.id}`));
    expect(await det.find(`exp-recall-error-${seatEntry.id}`)).toHaveTextContent('该经验已被其他岗位修改，请刷新后重试');
    expect(det.get(`exp-recall-expire-${seatEntry.id}`)).toBeEnabled();
    expect((await h.client.call('experience/get', { id: seatEntry.id })).status).toBe('active');

    await act(async () => {
      await h.client.call('experience/delete', { id: shared.id });
      await h.client.call('experience/delete', { id: foreign.id });
    });
    for (const id of [shared.id, foreign.id]) {
      expect(await det.find(`exp-recall-unavailable-${id}`)).toBeInTheDocument();
      expect(det.query(`exp-recall-expire-${id}`)).not.toBeInTheDocument();
    }
    expect(within(detEl2).queryByText('异步返回可能晚于切换，必须丢弃过期响应。')).not.toBeInTheDocument();
    expect(within(detEl2).queryByText('通过 experience/get 兜底拉取。')).not.toBeInTheDocument();
    expect(det.get(`exp-recall-item-${shared.id}`)).toHaveTextContent('切换工作区先校验请求序号');
    expect(det.get(`exp-recall-item-${foreign.id}`)).toHaveTextContent('另一目录继承的经验');

    await act(async () => {
      await h.client.call('experience/setStatus', { id: alreadyExpired.id, status: 'active' });
    });
    await waitFor(() => expect(det.get(`exp-recall-expire-${alreadyExpired.id}`)).toBeEnabled());
    expect(det.query(`exp-recall-expired-${alreadyExpired.id}`)).not.toBeInTheDocument();

    await user.click(toggle);
    expect(screen.queryByTestId(`exp-recall-details-${ev.seq}`)).not.toBeInTheDocument();
    await user.click(toggle);
    const again = scopeIds(await screen.findByTestId(`exp-recall-details-${ev.seq}`));
    expect(await again.find(`exp-recall-unavailable-${shared.id}`)).toBeInTheDocument();
  });
});

describe('ExperienceUi: Round-1 review regressions', () => {
  it('preserves comma-containing paths with minimal patch, counts Unicode code points, keeps draft on update, and clears stale results on filter switch', async () => {
    const { h, repoDir, leadSeat } = await setupExpTask('表单与筛选回归测试');
    const originalPaths = ['docs/a,b.md', 'docs/全角，示例.md'];
    const seeded = await createExp(h.client, repoDir!, '原始标题', '原始正文', {
      scope: 'seat',
      seatHandle: leadSeat.handle,
      category: 'convention',
      paths: originalPaths,
    });
    const sharedEntry = await createExp(h.client, repoDir!, '公共规范不可误删', '仅公共。', { scope: 'shared', category: 'convention' });

    const { client: wrapped, calls } = wrapKernelClient(h.client);
    let rejectSeatQuery: ((err: Error) => void) | null = null;
    let blockSeatQuery = false;
    const client = interceptClient(wrapped, {
      'experience/list': async (params, next) =>
        blockSeatQuery && params.scope === 'seat' && params.seatHandle === leadSeat.handle
          ? new Promise<ExperienceListResult>((_r, rej) => {
              rejectSeatQuery = rej;
            })
          : next(),
    });

    const user = userEvent.setup();
    renderWithSwarm(
      client,
      <>
        <OpenDrawerHelper handle={leadSeat.handle} />
        <RolesView />
        <SeatDrawer />
      </>,
    );

    const drawer = scopeIds(await openSeatDrawer(user));
    await drawer.find(`experience-entry-${seeded.id}`);
    await user.click(drawer.get(`exp-edit-${seeded.id}`));
    const dlg = scopeIds(await screen.findByTestId('experience-form-dialog'));
    await user.clear(dlg.get('exp-form-title'));
    await user.type(dlg.get('exp-form-title'), '仅修改标题');
    await user.click(dlg.get('exp-form-submit'));
    await waitFor(() => expect(screen.queryByTestId('experience-form-dialog')).not.toBeInTheDocument());
    expect((calls.find((c) => c.method === 'experience/update')!.params as { patch: Record<string, unknown> }).patch).toEqual({
      title: '仅修改标题',
    });
    expect((await h.client.call('experience/get', { id: seeded.id })).paths).toEqual(originalPaths);
    await user.click(screen.getByRole('button', { name: '关闭成员配置面板' }));

    const tabEl = await openWorkspaceExpTab(user);
    const tab = scopeIds(tabEl);
    await user.click(tab.get('workspace-exp-add-btn'));
    const form = scopeIds(await screen.findByTestId('experience-form-dialog'));
    expect(form.get('exp-form-cat-convention')).toHaveAttribute('aria-checked', 'true');
    const sixty = '𠮷'.repeat(60);
    await user.click(form.get('exp-form-scope-shared'));
    await user.type(form.get('exp-form-title'), sixty);
    await user.type(form.get('exp-form-detail'), '保留草稿不被清空');
    await act(async () => {
      await createExp(h.client, repoDir!, '后台条目', '触发更新', { scope: 'seat', seatHandle: '新出现的协作者', category: 'playbook' });
    });
    expect((form.get('exp-form-title') as HTMLInputElement).value).toBe(sixty);
    await user.click(form.get('exp-form-submit'));
    await waitFor(() => expect(screen.queryByTestId('experience-form-dialog')).not.toBeInTheDocument());
    expect(await within(tabEl).findByText(sixty)).toBeInTheDocument();

    await user.click(tab.get('exp-filter-scope-shared'));
    expect(await tab.find(`experience-entry-${sharedEntry.id}`)).toBeInTheDocument();
    blockSeatQuery = true;
    await user.click(tab.get(`exp-filter-scope-seat-${leadSeat.handle}`));
    expect(tab.query(`experience-entry-${sharedEntry.id}`)).not.toBeInTheDocument();
    expect(tab.get('workspace-exp-loading')).toBeInTheDocument();
    await act(async () => {
      rejectSeatQuery?.(new Error('模拟岗位经验查询失败'));
    });
    expect(await tab.find('workspace-exp-error')).toHaveTextContent('模拟岗位经验查询失败');
    expect(tab.query(`experience-entry-${sharedEntry.id}`)).not.toBeInTheDocument();
  });

  it('aborts cleanup atomically via expectedPlanToken on concurrent drift, refreshes preview, then succeeds', async () => {
    const { h, repoDir } = await setupExpTask('原子令牌并发冲突测试');
    const expA = await createExp(h.client, repoDir!, '预览中的过期条目 A', '详情 A', { scope: 'shared', category: 'pitfall' });
    await h.client.call('experience/setStatus', { id: expA.id, status: 'expired' });
    const expB = await createExp(h.client, repoDir!, '并发新增过期条目 B', '详情 B', { scope: 'shared', category: 'pitfall' });

    let injected = false;
    const seenTokens: (string | undefined)[] = [];
    const client = interceptClient(h.client, {
      'experience/cleanup': async (params, next) => {
        if (!params.dryRun) {
          seenTokens.push(params.expectedPlanToken);
          if (!injected) {
            injected = true;
            await h.client.call('experience/setStatus', { id: expB.id, status: 'expired' });
          }
        }
        return next();
      },
    });

    const user = userEvent.setup();
    renderWithSwarm(client, <RolesView />);
    const tab = scopeIds(await openWorkspaceExpTab(user));
    await user.click(tab.get('workspace-exp-more-btn'));
    await user.click(await screen.findByTestId('workspace-exp-cleanup-btn'));

    const dialog = scopeIds(await screen.findByTestId('experience-cleanup-dialog'));
    await dialog.find('exp-cleanup-actions');
    expect(dialog.get('exp-cleanup-actions')).toHaveTextContent('预览中的过期条目 A');
    expect(dialog.get('exp-cleanup-actions')).not.toHaveTextContent('并发新增过期条目 B');

    await user.click(dialog.get('exp-cleanup-confirm'));
    expect(await dialog.find('exp-cleanup-drift-alert')).toHaveTextContent('整理计划已变更，已自动刷新最新预览，请重新确认');
    expect(dialog.get('exp-cleanup-actions')).toHaveTextContent('并发新增过期条目 B');
    expect(await h.client.call('experience/get', { id: expA.id })).toBeTruthy();
    expect(await h.client.call('experience/get', { id: expB.id })).toBeTruthy();

    await user.click(dialog.get('exp-cleanup-confirm'));
    expect(await dialog.find('exp-cleanup-done')).toHaveTextContent('整理已完成');
    expect(seenTokens[0]).toBeTruthy();
    expect(seenTokens[1]).toBeTruthy();
    expect(seenTokens[1]).not.toBe(seenTokens[0]);
  });

  it('paginates 501 identical-filter entries via offset/hasMore load-more in both RolesView and SeatDrawer', async () => {
    const { h, repoDir, leadSeat } = await setupExpTask('同条件 501 条分页测试');
    const oldest = await createExp(h.client, repoDir!, '独特古老经验XYZ999', '超过 500 条分页测试。', {
      scope: 'seat',
      seatHandle: leadSeat.handle,
      category: 'convention',
    });
    const baseTs = Date.now() + 10_000;
    h.store.tx(() => {
      for (let i = 0; i < 500; i++) {
        h.store.experience.insert({
          id: `exp_same_${i}` as typeof oldest.id,
          projectDir: oldest.projectDir,
          scope: 'seat',
          seatHandle: leadSeat.handle,
          category: 'convention',
          title: '批量规范标题',
          detail: '批量正文',
          paths: [],
          status: 'active',
          pinned: false,
          sourceTaskId: null,
          sourceSeatHandle: leadSeat.handle,
          sourceModelId: null,
          sourceBackend: null,
          hitCount: 0,
          createdAt: baseTs + i,
          updatedAt: baseTs + i,
        });
      }
    });

    const user = userEvent.setup();
    renderWithSwarm(
      h.client,
      <>
        <OpenDrawerHelper handle={leadSeat.handle} />
        <RolesView />
        <SeatDrawer />
      </>,
    );

    const tab = scopeIds(await openWorkspaceExpTab(user));
    await user.click(await tab.find(`exp-filter-scope-seat-${leadSeat.handle}`));
    const loadMoreRoles = await tab.find('workspace-exp-load-more');
    expect(loadMoreRoles).toHaveTextContent('500 / 501');
    expect(tab.query(`experience-entry-${oldest.id}`)).not.toBeInTheDocument();
    await user.click(loadMoreRoles);
    expect(await tab.find(`experience-entry-${oldest.id}`)).toBeInTheDocument();
    await waitFor(() => expect(tab.query('workspace-exp-load-more')).not.toBeInTheDocument());

    await user.click(tab.get('exp-filter-scope-all'));
    await user.type(tab.get('workspace-exp-search'), '独特古老经验XYZ999');
    expect(await tab.find(`experience-entry-${oldest.id}`)).toBeInTheDocument();

    const drawer = scopeIds(await openSeatDrawer(user));
    const loadMoreDrawer = await drawer.find('seat-exp-load-more');
    expect(loadMoreDrawer).toHaveTextContent('500 / 501');
    await user.click(loadMoreDrawer);
    expect(await drawer.find(`experience-entry-${oldest.id}`)).toBeInTheDocument();
    await waitFor(() => expect(drawer.query('seat-exp-load-more')).not.toBeInTheDocument());
  }, 60_000);
});
