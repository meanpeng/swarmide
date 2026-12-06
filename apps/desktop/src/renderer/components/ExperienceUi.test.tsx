import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  EXPERIENCE_LIMITS,
  type AbsPath,
  type BoardSeq,
  type CommandName,
  type CommandParams,
  type CommandResult,
  type ExperienceCleanupResult,
  type ExperienceListResult,
  type KernelClient,
  type ModelRef,
  type SeatId,
  type TaskId,
} from '@swarmide/shared';
import type { SwarmDesktopApi } from '../../shared/desktopApi';
import { createKernelTestHarness, wrapKernelClient } from '../test/kernelTestHarness';
import { SwarmProvider, useSwarm } from '../store/SwarmContext';
import { SeatDrawer } from './SeatDrawer';
import { RolesView } from './RolesView';
import { TimelineView } from './TimelineView';

const LEAD_MODEL: ModelRef = { backend: 'claude-code', modelId: 'claude-sonnet-4-6', effort: null };
const tempDirs: string[] = [];
const originalSwarmDesktop = window.swarmDesktop;

function makeTempWorkspace(prefix: string): AbsPath {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir as AbsPath;
}

afterEach(() => {
  window.swarmDesktop = originalSwarmDesktop;
  while (tempDirs.length > 0) {
    try { fs.rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function OpenDrawerHelper({ handle }: { handle: string }) {
  const { snapshot, setDrawerSeatId } = useSwarm();
  const seat = snapshot?.seats.find((s) => s.handle === handle);
  return (
    <button type="button" data-testid="open-drawer-helper" disabled={!seat} onClick={() => seat && setDrawerSeatId(seat.id)}>
      open-{handle}
    </button>
  );
}

function interceptClient(
  base: KernelClient,
  overrides: Partial<{ [K in CommandName]: (params: CommandParams<K>, next: () => Promise<CommandResult<K>>) => Promise<CommandResult<K>> }>,
): KernelClient {
  return {
    call<K extends CommandName>(method: K, params: CommandParams<K>): Promise<CommandResult<K>> {
      const fn = overrides[method] as ((p: CommandParams<K>, next: () => Promise<CommandResult<K>>) => Promise<CommandResult<K>>) | undefined;
      return fn ? fn(params, () => base.call(method, params)) : base.call(method, params);
    },
    on: base.on.bind(base),
  };
}

async function setupTask(title: string, projectDir: AbsPath | null = makeTempWorkspace('swarmide-exp-')) {
  const h = createKernelTestHarness();
  const created = await h.orch.createTask({ title, projectDir, lead: LEAD_MODEL, permission: 'auto_edit' });
  const leadSeat = created.seats.find((s) => s.id === created.task.leadSeatId)!;
  return { h, repoDir: projectDir, created, leadSeat };
}

async function openDrawer(user: ReturnType<typeof userEvent.setup>) {
  const btn = await screen.findByTestId('open-drawer-helper');
  await waitFor(() => expect(btn).toBeEnabled());
  await user.click(btn);
  return screen.findByTestId('seat-drawer');
}

async function openExpTab(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('tab', { name: '工作区经验' }));
  return screen.findByTestId('workspace-experience-tab');
}

describe('ExperienceUi: SeatDrawer project experience section', () => {
  it('supports create (with limit validation), edit, pin, expire/restore, and delete', async () => {
    const { h, repoDir, created, leadSeat } = await setupTask('前端重构任务');
    const seeded = await h.client.call('experience/create', {
      projectDir: repoDir!,
      scope: 'seat',
      seatHandle: leadSeat.handle,
      category: 'pitfall',
      title: '先跑类型检查再提审',
      detail: '修改共享组件后务必执行 npm run typecheck 避免漏改引用。',
      paths: ['apps/desktop/src/renderer'],
      pinned: false,
      sourceTaskId: created.task.id,
      sourceSeatHandle: leadSeat.handle,
    });

    const user = userEvent.setup();
    render(<SwarmProvider injectedClient={h.client}><OpenDrawerHelper handle={leadSeat.handle} /><SeatDrawer /></SwarmProvider>);
    const drawer = await openDrawer(user);
    const expSection = await within(drawer).findByTestId('seat-drawer-experience');

    const seededCard = await within(expSection).findByTestId(`experience-entry-${seeded.id}`);
    expect(within(seededCard).getByText('先跑类型检查再提审')).toBeInTheDocument();
    expect(within(seededCard).getByText('踩坑教训')).toBeInTheDocument();
    expect(within(seededCard).getByText('apps/desktop/src/renderer')).toBeInTheDocument();

    // Title limit validation then valid create
    await user.click(within(expSection).getByTestId('seat-exp-add-btn'));
    const form = await screen.findByTestId('experience-form-dialog');
    await user.type(within(form).getByTestId('exp-form-title'), '超'.repeat(EXPERIENCE_LIMITS.TITLE_MAX_LEN + 2));
    await user.type(within(form).getByTestId('exp-form-detail'), '详细内容说明');
    await user.click(within(form).getByTestId('exp-form-submit'));
    expect(await within(form).findByTestId('exp-form-error')).toHaveTextContent(`标题不能超过 ${EXPERIENCE_LIMITS.TITLE_MAX_LEN} 字`);

    await user.clear(within(form).getByTestId('exp-form-title'));
    await user.type(within(form).getByTestId('exp-form-title'), '优先复用 shadcn 原语');
    await user.click(within(form).getByTestId('exp-form-cat-convention'));
    await user.type(within(form).getByTestId('exp-form-paths'), 'apps/desktop/src/renderer/components/ui');
    await user.click(within(form).getByTestId('exp-form-submit'));
    await waitFor(() => expect(screen.queryByTestId('experience-form-dialog')).not.toBeInTheDocument());
    expect(await within(expSection).findByText('优先复用 shadcn 原语')).toBeInTheDocument();

    // Pin -> Edit -> Expire -> Restore -> Delete
    await user.click(within(seededCard).getByTestId(`exp-pin-${seeded.id}`));
    await waitFor(() => {
      const c = within(expSection).getByTestId(`experience-entry-${seeded.id}`);
      expect(c).toHaveAttribute('data-pinned', 'true');
      expect(within(c).getByTestId('exp-badge-pinned')).toBeInTheDocument();
    });

    await user.click(within(expSection).getByTestId(`exp-edit-${seeded.id}`));
    const edit = await screen.findByTestId('experience-form-dialog');
    await user.clear(within(edit).getByTestId('exp-form-title'));
    await user.type(within(edit).getByTestId('exp-form-title'), '先跑全量类型检查再提审');
    await user.click(within(edit).getByTestId('exp-form-submit'));
    await waitFor(() => expect(within(expSection).getByText('先跑全量类型检查再提审')).toBeInTheDocument());

    await user.click(within(expSection).getByTestId(`exp-status-${seeded.id}`));
    await waitFor(() => {
      const c = within(expSection).getByTestId(`experience-entry-${seeded.id}`);
      expect(c).toHaveAttribute('data-status', 'expired');
      expect(within(c).getByTestId('exp-badge-expired')).toBeInTheDocument();
    });
    await user.click(within(expSection).getByTestId(`exp-status-${seeded.id}`));
    await waitFor(() => expect(within(expSection).getByTestId(`experience-entry-${seeded.id}`)).toHaveAttribute('data-status', 'active'));

    await user.click(within(expSection).getByTestId(`exp-delete-${seeded.id}`));
    await user.click(within(expSection).getByTestId(`exp-confirm-delete-${seeded.id}`));
    await waitFor(() => expect(within(expSection).queryByTestId(`experience-entry-${seeded.id}`)).not.toBeInTheDocument());
  });

  it('degrades gracefully in solo chat (projectDir === null) and shows over-threshold alert when exceeded', async () => {
    const solo = await setupTask('纯单聊会话', null);
    const user = userEvent.setup();
    const { unmount } = render(<SwarmProvider injectedClient={solo.h.client}><OpenDrawerHelper handle={solo.leadSeat.handle} /><SeatDrawer /></SwarmProvider>);
    const drawer1 = await openDrawer(user);
    expect(await within(drawer1).findByTestId('seat-exp-no-workspace')).toHaveTextContent('当前为纯对话模式，未绑定项目目录');
    expect(within(drawer1).queryByTestId('seat-exp-add-btn')).not.toBeInTheDocument();
    unmount();

    const { h, leadSeat } = await setupTask('超阈值提示测试');
    const client = interceptClient(h.client, {
      'experience/list': async (_p, next): Promise<ExperienceListResult> => ({
        ...(await next()),
        overThreshold: [{ scope: 'seat', seatHandle: leadSeat.handle, activeCount: 43, threshold: 40 }],
      }),
    });
    render(<SwarmProvider injectedClient={client}><OpenDrawerHelper handle={leadSeat.handle} /><SeatDrawer /></SwarmProvider>);
    const drawer2 = await openDrawer(user);
    const alert = await within(drawer2).findByTestId('seat-exp-over-threshold');
    expect(alert).toHaveTextContent('43');
    expect(alert).toHaveTextContent('40');
    await user.click(within(alert).getByTestId('seat-exp-cleanup-btn'));
    expect(await screen.findByTestId('experience-cleanup-dialog')).toBeInTheDocument();
  });
});

describe('ExperienceUi: RolesView Workspace Experience tab (P1 + P2)', () => {
  it('filters by scope/status/category/keyword, promotes seat entry to shared, and opens mirror dir with fallback', async () => {
    const { h, repoDir } = await setupTask('工作区经验管理');
    const sharedEntry = await h.client.call('experience/create', {
      projectDir: repoDir!, scope: 'shared', category: 'convention',
      title: '统一使用 Vitest 跑前端单测', detail: '所有桌面端测试统一使用 vitest。', paths: ['apps/desktop/vitest.config.ts'],
    });
    const seatEntry = await h.client.call('experience/create', {
      projectDir: repoDir!, scope: 'seat', seatHandle: '已离任架构师', category: 'pitfall',
      title: 'SQLite WAL 模式注意锁冲突', detail: '并发写入需保持短事务。',
    });
    const expiredEntry = await h.client.call('experience/create', {
      projectDir: repoDir!, scope: 'shared', category: 'playbook', title: '旧版构建脚本步骤', detail: '已废弃。',
    });
    await h.client.call('experience/setStatus', { id: expiredEntry.id, status: 'expired' });

    const openInFinder = vi.fn(async (_p: string) => ({ ok: true }));
    window.swarmDesktop = { openInFinder } as unknown as SwarmDesktopApi;

    const user = userEvent.setup();
    render(<SwarmProvider injectedClient={h.client}><RolesView /></SwarmProvider>);
    const tab = await openExpTab(user);

    expect(await within(tab).findByTestId(`experience-entry-${sharedEntry.id}`)).toBeInTheDocument();
    expect(within(tab).getByTestId('exp-filter-scope-seat-已离任架构师')).toHaveTextContent('(历史)');

    await user.click(within(tab).getByTestId('exp-filter-scope-shared'));
    expect(within(tab).queryByTestId(`experience-entry-${seatEntry.id}`)).not.toBeInTheDocument();

    await user.click(within(tab).getByTestId('exp-filter-scope-all'));
    await user.click(within(tab).getByTestId('exp-filter-status-expired'));
    expect(within(tab).getByTestId(`experience-entry-${expiredEntry.id}`)).toBeInTheDocument();
    expect(within(tab).queryByTestId(`experience-entry-${sharedEntry.id}`)).not.toBeInTheDocument();

    await user.click(within(tab).getByTestId('exp-filter-status-all'));
    await user.click(within(tab).getByTestId('exp-filter-cat-pitfall'));
    expect(within(tab).getByTestId(`experience-entry-${seatEntry.id}`)).toBeInTheDocument();

    await user.click(within(tab).getByTestId('exp-filter-cat-all'));
    await user.type(within(tab).getByTestId('workspace-exp-search'), 'Vitest');
    expect(within(tab).getByTestId(`experience-entry-${sharedEntry.id}`)).toBeInTheDocument();
    expect(within(tab).queryByTestId(`experience-entry-${seatEntry.id}`)).not.toBeInTheDocument();

    await user.clear(within(tab).getByTestId('workspace-exp-search'));
    await user.click(within(tab).getByTestId(`exp-promote-${seatEntry.id}`));
    await waitFor(() => {
      const promoted = within(tab).getByTestId(`experience-entry-${seatEntry.id}`);
      expect(within(promoted).getByText('工作区公共')).toBeInTheDocument();
      expect(within(promoted).queryByTestId(`exp-promote-${seatEntry.id}`)).not.toBeInTheDocument();
    });

    await user.click(within(tab).getByTestId('workspace-exp-open-mirror-btn'));
    await waitFor(() => expect(openInFinder).toHaveBeenCalledTimes(1));
    window.swarmDesktop = undefined;
    await user.click(within(tab).getByTestId('workspace-exp-open-mirror-btn'));
    expect(await within(tab).findByTestId('workspace-exp-mirror-notice')).toHaveTextContent('当前运行环境不支持直接打开本地目录');
  });

  it('runs P2 cleanup preview/execute and on-demand export with error display', async () => {
    const { h, repoDir } = await setupTask('P2 整理与导出测试');
    await h.client.call('experience/create', {
      projectDir: repoDir!, scope: 'shared', category: 'convention', title: '导出测试条目', detail: '验证按需导出。',
    });

    const mockPreview: ExperienceCleanupResult = {
      projectDir: repoDir!, dryRun: true, mergedCount: 1, prunedExpiredCount: 2, protectedPinnedCount: 3,
      actions: [
        { kind: 'merge_duplicate', keepId: 'exp_keep' as never, keepTitle: '保留条目 A', removeIds: ['exp_dup' as never], removeTitles: ['重复条目 A2'], reason: '标题相似' },
        { kind: 'prune_expired', keepId: null, keepTitle: null, removeIds: ['exp_old1' as never, 'exp_old2' as never], removeTitles: ['过期条目 1', '过期条目 2'], reason: '已过期' },
      ],
    };
    const client = interceptClient(h.client, {
      'experience/cleanup': async (params) => ({ ...mockPreview, dryRun: Boolean(params.dryRun) }),
    });
    const spy = vi.spyOn(client, 'call');

    const user = userEvent.setup();
    render(<SwarmProvider injectedClient={client}><RolesView /></SwarmProvider>);
    const tab = await openExpTab(user);

    await user.click(within(tab).getByTestId('workspace-exp-cleanup-btn'));
    const cdlg = await screen.findByTestId('experience-cleanup-dialog');
    const stats = await within(cdlg).findByTestId('exp-cleanup-stats');
    expect(stats).toHaveTextContent('待合并重复');
    expect(stats).toHaveTextContent('受保护置顶');
    expect(within(cdlg).getByTestId('exp-cleanup-actions')).toHaveTextContent('过期条目 1、过期条目 2');
    expect(spy.mock.calls.some(([m, p]) => m === 'experience/cleanup' && (p as { dryRun?: boolean }).dryRun === true)).toBe(true);
    expect(spy.mock.calls.some(([m, p]) => m === 'experience/cleanup' && (p as { dryRun?: boolean }).dryRun === false)).toBe(false);

    await user.click(within(cdlg).getByTestId('exp-cleanup-confirm'));
    expect(await within(cdlg).findByTestId('exp-cleanup-done')).toHaveTextContent('整理已完成');
    await user.click(within(cdlg).getByRole('button', { name: '关闭' }));

    await user.click(within(tab).getByTestId('workspace-exp-export-btn'));
    const edlg = await screen.findByTestId('experience-export-dialog');
    const input = within(edlg).getByTestId('exp-export-subdir-input') as HTMLInputElement;
    expect(input.value).toBe('.swarmide/experience');
    await user.click(within(edlg).getByTestId('exp-export-submit'));
    expect(await within(edlg).findByTestId('exp-export-result')).toHaveTextContent('导出成功');

    await user.clear(input);
    await user.type(input, '../escape-dir');
    await user.click(within(edlg).getByTestId('exp-export-submit'));
    expect(await within(edlg).findByTestId('exp-export-error')).toBeInTheDocument();
  });
});

describe('ExperienceUi: TimelineView lightweight notice & one-click undo', () => {
  it('renders collapsible row, expands details, opens drawer, supports undo, disabled undone state, and conflict error', async () => {
    const { h, repoDir, created, leadSeat } = await setupTask('时间线经验提示测试');
    const taskId = created.task.id as TaskId;
    const entry1 = await h.client.call('experience/create', {
      projectDir: repoDir!, scope: 'seat', seatHandle: leadSeat.handle, category: 'pitfall',
      title: '记得检查弹窗焦点恢复', detail: '关闭抽屉后应把焦点归还给触发按钮。',
    });
    const now = Date.now();
    const basePayload = { projectDir: repoDir!, actorSeatId: leadSeat.id as SeatId, actorHandle: leadSeat.handle };
    const ev1 = h.store.appendEvent({
      taskId, kind: 'system', from: { kind: 'kernel' }, body: '新增经验', createdAt: now,
      payload: { ...basePayload, type: 'experience_recorded', action: 'created', entryId: entry1.id, scope: 'seat', seatHandle: leadSeat.handle, category: 'pitfall', title: entry1.title },
    });
    const ev2 = h.store.appendEvent({
      taskId, kind: 'system', from: { kind: 'kernel' }, body: '已撤销', createdAt: now + 1,
      payload: { ...basePayload, type: 'experience_recorded', action: 'updated', entryId: 'exp_undone', scope: 'shared', seatHandle: null, category: 'convention', title: '已撤销的历史条目', undone: true, undoneAt: now + 2 },
    });
    const ev3 = h.store.appendEvent({
      taskId, kind: 'system', from: { kind: 'kernel' }, body: '冲突条目', createdAt: now + 3,
      payload: { ...basePayload, type: 'experience_recorded', action: 'updated', entryId: 'exp_conflict', scope: 'seat', seatHandle: leadSeat.handle, category: 'playbook', title: '后续已被修改的条目' },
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
    render(<SwarmProvider injectedClient={client}><TimelineView /><SeatDrawer /></SwarmProvider>);

    const toggle1 = await screen.findByTestId(`exp-notice-toggle-${ev1.seq}`);
    expect(toggle1).toHaveTextContent('记得检查弹窗焦点恢复');
    expect(screen.queryByTestId(`exp-notice-details-${ev1.seq}`)).not.toBeInTheDocument();

    await user.click(toggle1);
    const details1 = await screen.findByTestId(`exp-notice-details-${ev1.seq}`);
    expect(details1).toHaveTextContent('关闭抽屉后应把焦点归还给触发按钮。');
    await user.click(within(details1).getByTestId(`exp-notice-open-drawer-${ev1.seq}`));
    expect(await screen.findByTestId('seat-drawer')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '关闭职位配置面板' }));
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
});

describe('ExperienceUi: TimelineView recalled-experience strip', () => {
  it('collapses by default, expands with details / match badges / fallback fetch, and marks entries expired with success and failure feedback', async () => {
    const { h, repoDir, created, leadSeat } = await setupTask('时间线经验召回测试');
    const taskId = created.task.id as TaskId;
    const shared = await h.client.call('experience/create', {
      projectDir: repoDir!, scope: 'shared', category: 'pitfall',
      title: '切换工作区先校验请求序号', detail: '异步返回可能晚于切换，必须丢弃过期响应。', paths: ['apps/desktop/src/renderer/store'],
    });
    const seatEntry = await h.client.call('experience/create', {
      projectDir: repoDir!, scope: 'seat', seatHandle: leadSeat.handle, category: 'playbook',
      title: '提审前跑 typecheck', detail: '修改共享组件后先跑类型检查。',
    });
    const otherDir = makeTempWorkspace('swarmide-exp-other-');
    const foreign = await h.client.call('experience/create', {
      projectDir: otherDir, scope: 'shared', category: 'convention', title: '另一目录继承的经验', detail: '通过 experience/get 兜底拉取。',
    });
    const alreadyExpired = await h.client.call('experience/create', {
      projectDir: repoDir!, scope: 'shared', category: 'preference', title: '已过期的偏好', detail: '旧偏好。',
    });
    await h.client.call('experience/setStatus', { id: alreadyExpired.id, status: 'expired' });

    const items = [
      { id: shared.id, scope: 'shared', seatHandle: null, category: 'pitfall', title: shared.title, matchedBy: 'path' },
      { id: seatEntry.id, scope: 'seat', seatHandle: leadSeat.handle, category: 'playbook', title: seatEntry.title, matchedBy: 'fts' },
      { id: foreign.id, scope: 'shared', seatHandle: null, category: 'convention', title: foreign.title, matchedBy: 'fts' },
      { id: alreadyExpired.id, scope: 'shared', seatHandle: null, category: 'preference', title: alreadyExpired.title, matchedBy: 'path' },
      { id: 'exp_gone', scope: 'shared', seatHandle: null, category: 'pitfall', title: '已删除的经验', matchedBy: 'fts' },
    ];
    const ev = h.store.appendEvent({
      taskId, kind: 'system', from: { kind: 'kernel' }, body: `已为 @${leadSeat.handle} 主动召回 ${items.length} 条工作区经验`, createdAt: Date.now(),
      payload: { type: 'experience_recalled', projectDir: repoDir!, seatId: leadSeat.id as SeatId, seatHandle: leadSeat.handle, turnId: null, entries: items },
    });

    const getCalls: string[] = [];
    let failForeignOnce = true;
    const client = interceptClient(h.client, {
      'experience/get': async (params, next) => {
        getCalls.push(params.id);
        if (params.id === foreign.id && failForeignOnce) { failForeignOnce = false; throw new Error('内核暂时繁忙'); }
        return next();
      },
      'experience/setStatus': async (params, next) => {
        if (params.id === seatEntry.id) throw new Error('该经验已被其他岗位修改，请刷新后重试');
        return next();
      },
    });

    const user = userEvent.setup();
    render(<SwarmProvider injectedClient={client}><TimelineView /></SwarmProvider>);

    const toggle = await screen.findByTestId(`exp-recall-toggle-${ev.seq}`);
    expect(toggle).toHaveTextContent(`@${leadSeat.handle} 命中 5 条经验`);
    expect(toggle).toHaveTextContent('切换工作区先校验请求序号');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId(`exp-recall-details-${ev.seq}`)).not.toBeInTheDocument();
    expect(document.getElementById(`board-seq-${ev.seq}`)).toBe(screen.getByTestId('experience-recalled-row'));

    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    let details = await screen.findByTestId(`exp-recall-details-${ev.seq}`);
    const sharedItem = within(details).getByTestId(`exp-recall-item-${shared.id}`);
    expect(sharedItem).toHaveTextContent('踩坑教训');
    expect(sharedItem).toHaveTextContent('公共');
    expect(within(sharedItem).getByTestId(`exp-recall-matched-${shared.id}`)).toHaveTextContent('路径匹配');
    expect(await within(sharedItem).findByText('异步返回可能晚于切换，必须丢弃过期响应。')).toBeInTheDocument();
    expect(within(sharedItem).getByText('apps/desktop/src/renderer/store')).toBeInTheDocument();
    const seatItem = within(details).getByTestId(`exp-recall-item-${seatEntry.id}`);
    expect(seatItem).toHaveTextContent(`岗位 @${leadSeat.handle}`);
    expect(within(seatItem).getByTestId(`exp-recall-matched-${seatEntry.id}`)).toHaveTextContent('关键词匹配');

    // 不在本地 store 中的条目展开时向内核拉取；首次失败不会被记住，收起再展开即重试成功。
    expect(await within(details).findByTestId(`exp-recall-unavailable-${foreign.id}`)).toHaveTextContent('内核暂时繁忙');
    await user.click(toggle);
    await user.click(toggle);
    details = await screen.findByTestId(`exp-recall-details-${ev.seq}`);
    expect(await within(details).findByText('通过 experience/get 兜底拉取。')).toBeInTheDocument();
    expect(getCalls.filter((id) => id === foreign.id).length).toBeGreaterThanOrEqual(2);
    // 已删除的条目优雅提示且不提供过期按钮。
    expect(await within(details).findByTestId('exp-recall-unavailable-exp_gone')).toBeInTheDocument();
    expect(within(details).queryByTestId('exp-recall-expire-exp_gone')).not.toBeInTheDocument();

    // 已过期条目回显且禁用。
    await waitFor(() => expect(within(details).getByTestId(`exp-recall-expire-${alreadyExpired.id}`)).toBeDisabled());
    expect(within(details).getByTestId(`exp-recall-expired-${alreadyExpired.id}`)).toHaveTextContent('已过期');

    // 一键标记过期：成功。
    const expireBtn = within(details).getByTestId(`exp-recall-expire-${shared.id}`);
    await waitFor(() => expect(expireBtn).toBeEnabled());
    await user.click(expireBtn);
    await waitFor(() => {
      expect(within(details).getByTestId(`exp-recall-expire-${shared.id}`)).toHaveTextContent('已过期');
      expect(within(details).getByTestId(`exp-recall-expire-${shared.id}`)).toBeDisabled();
    });
    expect(within(details).getByTestId(`exp-recall-item-${shared.id}`)).toHaveAttribute('data-status', 'expired');
    expect((await h.client.call('experience/get', { id: shared.id })).status).toBe('expired');

    // 一键标记过期：失败内联提示，按钮可重试。
    await waitFor(() => expect(within(details).getByTestId(`exp-recall-expire-${seatEntry.id}`)).toBeEnabled());
    await user.click(within(details).getByTestId(`exp-recall-expire-${seatEntry.id}`));
    expect(await within(details).findByTestId(`exp-recall-error-${seatEntry.id}`)).toHaveTextContent('该经验已被其他岗位修改，请刷新后重试');
    expect(within(details).getByTestId(`exp-recall-expire-${seatEntry.id}`)).toBeEnabled();
    expect((await h.client.call('experience/get', { id: seatEntry.id })).status).toBe('active');

    // 回归：其他入口删除已读到详情的条目后，展开中的召回行同步切换为详情不可用，保留历史命中摘要。
    await act(async () => {
      await h.client.call('experience/delete', { id: shared.id });
      await h.client.call('experience/delete', { id: foreign.id });
    });
    for (const id of [shared.id, foreign.id]) {
      expect(await within(details).findByTestId(`exp-recall-unavailable-${id}`)).toBeInTheDocument();
      expect(within(details).queryByTestId(`exp-recall-expire-${id}`)).not.toBeInTheDocument();
    }
    expect(within(details).queryByText('异步返回可能晚于切换，必须丢弃过期响应。')).not.toBeInTheDocument();
    expect(within(details).queryByText('通过 experience/get 兜底拉取。')).not.toBeInTheDocument();
    expect(within(details).getByTestId(`exp-recall-item-${shared.id}`)).toHaveTextContent('切换工作区先校验请求序号');
    expect(within(details).getByTestId(`exp-recall-item-${foreign.id}`)).toHaveTextContent('另一目录继承的经验');

    // 其他入口恢复已过期条目后同步回显为可再次标记。
    await act(async () => { await h.client.call('experience/setStatus', { id: alreadyExpired.id, status: 'active' }); });
    await waitFor(() => expect(within(details).getByTestId(`exp-recall-expire-${alreadyExpired.id}`)).toBeEnabled());
    expect(within(details).queryByTestId(`exp-recall-expired-${alreadyExpired.id}`)).not.toBeInTheDocument();

    await user.click(toggle);
    expect(screen.queryByTestId(`exp-recall-details-${ev.seq}`)).not.toBeInTheDocument();
    // 收起再展开，已删除条目仍是不可用状态，不会回到旧详情。
    await user.click(toggle);
    const again = await screen.findByTestId(`exp-recall-details-${ev.seq}`);
    expect(await within(again).findByTestId(`exp-recall-unavailable-${shared.id}`)).toBeInTheDocument();
  });
});

describe('ExperienceUi: Round-1 review regressions', () => {
  it('preserves comma-containing paths with minimal patch, counts Unicode code points, keeps draft on update, and clears stale results on filter switch', async () => {
    const { h, repoDir, leadSeat } = await setupTask('表单与筛选回归测试');
    const originalPaths = ['docs/a,b.md', 'docs/全角，示例.md'];
    const seeded = await h.client.call('experience/create', {
      projectDir: repoDir!, scope: 'seat', seatHandle: leadSeat.handle, category: 'convention',
      title: '原始标题', detail: '原始正文', paths: originalPaths,
    });
    const sharedEntry = await h.client.call('experience/create', {
      projectDir: repoDir!, scope: 'shared', category: 'convention', title: '公共规范不可误删', detail: '仅公共。',
    });

    const { client: wrapped, calls } = wrapKernelClient(h.client);
    let rejectSeatQuery: ((err: Error) => void) | null = null;
    let blockSeatQuery = false;
    const client = interceptClient(wrapped, {
      'experience/list': async (params, next) => {
        if (blockSeatQuery && params.scope === 'seat' && params.seatHandle === leadSeat.handle) {
          return new Promise<ExperienceListResult>((_r, rej) => { rejectSeatQuery = rej; });
        }
        return next();
      },
    });

    const user = userEvent.setup();
    render(<SwarmProvider injectedClient={client}><OpenDrawerHelper handle={leadSeat.handle} /><RolesView /><SeatDrawer /></SwarmProvider>);

    // 1) Comma paths preserved with minimal patch
    const drawer = await openDrawer(user);
    await within(drawer).findByTestId(`experience-entry-${seeded.id}`);
    await user.click(within(drawer).getByTestId(`exp-edit-${seeded.id}`));
    const dlg = await screen.findByTestId('experience-form-dialog');
    await user.clear(within(dlg).getByTestId('exp-form-title'));
    await user.type(within(dlg).getByTestId('exp-form-title'), '仅修改标题');
    await user.click(within(dlg).getByTestId('exp-form-submit'));
    await waitFor(() => expect(screen.queryByTestId('experience-form-dialog')).not.toBeInTheDocument());
    expect((calls.find((c) => c.method === 'experience/update')!.params as { patch: Record<string, unknown> }).patch).toEqual({ title: '仅修改标题' });
    expect((await h.client.call('experience/get', { id: seeded.id })).paths).toEqual(originalPaths);
    await user.click(screen.getByRole('button', { name: '关闭职位配置面板' }));

    // 2) Unicode code points + radio aria-checked + draft preservation across background updates
    const tab = await openExpTab(user);
    await user.click(within(tab).getByTestId('workspace-exp-add-btn'));
    const form = await screen.findByTestId('experience-form-dialog');
    expect(within(form).getByTestId('exp-form-cat-convention')).toHaveAttribute('aria-checked', 'true');
    const sixty = '𠮷'.repeat(60);
    await user.click(within(form).getByTestId('exp-form-scope-shared'));
    await user.type(within(form).getByTestId('exp-form-title'), sixty);
    await user.type(within(form).getByTestId('exp-form-detail'), '保留草稿不被清空');
    await act(async () => {
      await h.client.call('experience/create', {
        projectDir: repoDir!, scope: 'seat', seatHandle: '新出现的协作者', category: 'playbook', title: '后台条目', detail: '触发更新',
      });
    });
    expect((within(form).getByTestId('exp-form-title') as HTMLInputElement).value).toBe(sixty);
    await user.click(within(form).getByTestId('exp-form-submit'));
    await waitFor(() => expect(screen.queryByTestId('experience-form-dialog')).not.toBeInTheDocument());
    expect(await within(tab).findByText(sixty)).toBeInTheDocument();

    // 3) Clear stale results on filter switch & never show previous entries on error
    await user.click(within(tab).getByTestId('exp-filter-scope-shared'));
    expect(await within(tab).findByTestId(`experience-entry-${sharedEntry.id}`)).toBeInTheDocument();
    blockSeatQuery = true;
    await user.click(within(tab).getByTestId(`exp-filter-scope-seat-${leadSeat.handle}`));
    expect(within(tab).queryByTestId(`experience-entry-${sharedEntry.id}`)).not.toBeInTheDocument();
    expect(within(tab).getByTestId('workspace-exp-loading')).toBeInTheDocument();
    await act(async () => { rejectSeatQuery?.(new Error('模拟岗位经验查询失败')); });
    expect(await within(tab).findByTestId('workspace-exp-error')).toHaveTextContent('模拟岗位经验查询失败');
    expect(within(tab).queryByTestId(`experience-entry-${sharedEntry.id}`)).not.toBeInTheDocument();
  });

  it('aborts cleanup atomically via expectedPlanToken on concurrent drift, refreshes preview, then succeeds', async () => {
    const { h, repoDir } = await setupTask('原子令牌并发冲突测试');
    const expA = await h.client.call('experience/create', { projectDir: repoDir!, scope: 'shared', category: 'pitfall', title: '预览中的过期条目 A', detail: '详情 A' });
    await h.client.call('experience/setStatus', { id: expA.id, status: 'expired' });
    const expB = await h.client.call('experience/create', { projectDir: repoDir!, scope: 'shared', category: 'pitfall', title: '并发新增过期条目 B', detail: '详情 B' });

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
    render(<SwarmProvider injectedClient={client}><RolesView /></SwarmProvider>);
    const tab = await openExpTab(user);
    await user.click(within(tab).getByTestId('workspace-exp-cleanup-btn'));

    const dialog = await screen.findByTestId('experience-cleanup-dialog');
    await within(dialog).findByTestId('exp-cleanup-actions');
    expect(within(dialog).getByTestId('exp-cleanup-actions')).toHaveTextContent('预览中的过期条目 A');
    expect(within(dialog).getByTestId('exp-cleanup-actions')).not.toHaveTextContent('并发新增过期条目 B');

    await user.click(within(dialog).getByTestId('exp-cleanup-confirm'));
    expect(await within(dialog).findByTestId('exp-cleanup-drift-alert')).toHaveTextContent('整理计划已变更，已自动刷新最新预览，请重新确认');
    expect(within(dialog).getByTestId('exp-cleanup-actions')).toHaveTextContent('并发新增过期条目 B');
    expect(await h.client.call('experience/get', { id: expA.id })).toBeTruthy();
    expect(await h.client.call('experience/get', { id: expB.id })).toBeTruthy();

    await user.click(within(dialog).getByTestId('exp-cleanup-confirm'));
    expect(await within(dialog).findByTestId('exp-cleanup-done')).toHaveTextContent('整理已完成');
    expect(seenTokens[0]).toBeTruthy();
    expect(seenTokens[1]).toBeTruthy();
    expect(seenTokens[1]).not.toBe(seenTokens[0]);
  });

  it('paginates 501 identical-filter entries via offset/hasMore load-more in both RolesView and SeatDrawer', async () => {
    const { h, repoDir, leadSeat } = await setupTask('同条件 501 条分页测试');
    const oldest = await h.client.call('experience/create', {
      projectDir: repoDir!, scope: 'seat', seatHandle: leadSeat.handle, category: 'convention',
      title: '独特古老经验XYZ999', detail: '超过 500 条分页测试。',
    });
    const baseTs = Date.now() + 10_000;
    h.store.tx(() => {
      for (let i = 0; i < 500; i++) {
        h.store.experience.insert({
          id: `exp_same_${i}` as typeof oldest.id, projectDir: oldest.projectDir, scope: 'seat',
          seatHandle: leadSeat.handle, category: 'convention', title: '批量规范标题', detail: '批量正文',
          paths: [], status: 'active', pinned: false, sourceTaskId: null, sourceSeatHandle: leadSeat.handle,
          sourceModelId: null, sourceBackend: null, hitCount: 0, createdAt: baseTs + i, updatedAt: baseTs + i,
        });
      }
    });

    const user = userEvent.setup();
    render(<SwarmProvider injectedClient={h.client}><OpenDrawerHelper handle={leadSeat.handle} /><RolesView /><SeatDrawer /></SwarmProvider>);

    const tab = await openExpTab(user);
    await user.click(await within(tab).findByTestId(`exp-filter-scope-seat-${leadSeat.handle}`));
    const loadMoreRoles = await within(tab).findByTestId('workspace-exp-load-more');
    expect(loadMoreRoles).toHaveTextContent('500 / 501');
    expect(within(tab).queryByTestId(`experience-entry-${oldest.id}`)).not.toBeInTheDocument();
    await user.click(loadMoreRoles);
    expect(await within(tab).findByTestId(`experience-entry-${oldest.id}`)).toBeInTheDocument();
    await waitFor(() => expect(within(tab).queryByTestId('workspace-exp-load-more')).not.toBeInTheDocument());

    // Search unique title across 501 items via kernel query
    await user.click(within(tab).getByTestId('exp-filter-scope-all'));
    await user.type(within(tab).getByTestId('workspace-exp-search'), '独特古老经验XYZ999');
    expect(await within(tab).findByTestId(`experience-entry-${oldest.id}`)).toBeInTheDocument();

    // SeatDrawer pagination
    const drawer = await openDrawer(user);
    const loadMoreDrawer = await within(drawer).findByTestId('seat-exp-load-more');
    expect(loadMoreDrawer).toHaveTextContent('500 / 501');
    await user.click(loadMoreDrawer);
    expect(await within(drawer).findByTestId(`experience-entry-${oldest.id}`)).toBeInTheDocument();
    await waitFor(() => expect(within(drawer).queryByTestId('seat-exp-load-more')).not.toBeInTheDocument());
  }, 60_000);
});
