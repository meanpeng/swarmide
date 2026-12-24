import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { CommandParams } from '@swarmide/shared';
import { App } from '../App';
import { leadWorkingDir, workspaceRoots } from '../lib/workspaceRoots';
import { createKernelTestHarness, createTempDir, createTempGitRepo, seedStandardWorkspace } from '../test/kernelTestHarness';

function createEmptyGitRepo(): string {
  const dir = createTempDir('swarmide-empty-git-');
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

describe('Isolated worktree draft toggle, per-project memory & opened task UI', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it('draft switch defaults off, disables with reason for non-Git and commitless repos, remembers per project, warns when main is dirty, and passes isolatedWorktree on create', async () => {
    const repoA = createTempGitRepo({ 'app.ts': 'export const a = 1;\n' });
    const repoB = createTempGitRepo({ 'index.ts': 'export const b = 1;\n' });
    const nonGit = createTempDir('swarmide-nongit-');
    const emptyGit = createEmptyGitRepo();

    // Make repoA dirty so we verify the pre-create warning ("这些改动不会带进去")
    repoA.writeFile('app.ts', 'export const a = 2;\n');

    const h = createKernelTestHarness({ withTempDir: true });
    await seedStandardWorkspace(h, { projectDir: repoA.repoDir, withoutPendingItems: true });
    const callSpy = vi.spyOn(h.client, 'call');
    const selectDirMock = vi.fn<() => Promise<string | null>>();
    window.swarmDesktop = {
      ...(window.swarmDesktop ?? ({} as NonNullable<typeof window.swarmDesktop>)),
      selectDirectory: selectDirMock,
    };

    const user = userEvent.setup();
    render(<App injectedClient={h.client} />);
    await screen.findByRole('heading', { name: '打开预览，我要调UI' });

    // Enter new task draft
    await user.click(screen.getByTestId('new-task-btn'));
    const sw = await screen.findByTestId('draft-isolated-worktree-switch');
    // Wait until git/status completes and enables the switch for repoA
    await waitFor(() => expect(sw).not.toBeDisabled());
    expect(sw).toHaveAttribute('data-state', 'unchecked'); // default OFF
    expect(screen.queryByTestId('draft-isolated-dirty-warning')).not.toBeInTheDocument();

    // Enable for repoA -> dirty warning appears ("这些改动不会带进去")
    await user.click(sw);
    expect(sw).toHaveAttribute('data-state', 'checked');
    expect(screen.getByTestId('draft-isolated-target')).toHaveTextContent('main');
    expect(screen.getByTestId('draft-isolated-dirty-warning')).toHaveTextContent(/未提交改动.*不会带进去/);

    // Switch to non-Git dir -> disabled with reason
    selectDirMock.mockResolvedValueOnce(nonGit);
    await user.click(screen.getByTestId('draft-project-btn'));
    await waitFor(() => expect(screen.getByTestId('draft-isolated-reason')).toHaveTextContent(/非 Git/));
    expect(screen.getByTestId('draft-isolated-worktree-switch')).toBeDisabled();
    expect(screen.getByTestId('draft-isolated-worktree-switch')).toHaveAttribute('data-state', 'unchecked');

    // Switch to commitless Git repo -> disabled with reason
    selectDirMock.mockResolvedValueOnce(emptyGit);
    await user.click(screen.getByTestId('draft-project-btn'));
    await waitFor(() => expect(screen.getByTestId('draft-isolated-reason')).toHaveTextContent(/尚无提交/));
    expect(screen.getByTestId('draft-isolated-worktree-switch')).toBeDisabled();

    // Switch to repoB (never enabled) -> enabled & OFF (independent per-project memory)
    selectDirMock.mockResolvedValueOnce(repoB.repoDir);
    await user.click(screen.getByTestId('draft-project-btn'));
    await waitFor(() => expect(screen.getByTestId('draft-isolated-worktree-switch')).not.toBeDisabled());
    expect(screen.getByTestId('draft-isolated-worktree-switch')).toHaveAttribute('data-state', 'unchecked');

    // Switch back to repoA -> remembered as ON!
    selectDirMock.mockResolvedValueOnce(repoA.repoDir);
    await user.click(screen.getByTestId('draft-project-btn'));
    await waitFor(() => expect(screen.getByTestId('draft-isolated-worktree-switch')).toHaveAttribute('data-state', 'checked'));

    // Send first message -> creates isolated task with isolatedWorktree: true
    await user.click(screen.getByTestId('composer-editor'));
    await user.keyboard('在独立工作树修改 app.ts');
    await user.click(screen.getByTestId('composer-send-btn'));

    await waitFor(() => {
      const createCall = callSpy.mock.calls.find(([m]) => m === 'task/create');
      expect(createCall).toBeDefined();
      expect((createCall![1] as CommandParams<'task/create'>).isolatedWorktree).toBe(true);
    });

    // Opened isolated task displays badge + target branch in TopBar & RightPanel
    const badge = await screen.findByTestId('topbar-isolated-badge');
    expect(badge).toHaveTextContent('独立工作树');
    expect(badge).toHaveTextContent('main');

    const expandBtn = screen.queryByRole('button', { name: '展开右侧栏' });
    if (expandBtn) await user.click(expandBtn);
    const rpIso = await screen.findByTestId('right-panel-isolated-worktree');
    expect(rpIso).toHaveTextContent('独立工作树');
    expect(rpIso).toHaveTextContent('main');

    // Verify the created task in kernel actually has a live isolated worktree distinct from repoA
    const createdTask = h.store.tasks.listTasks(false).find((t) => t.isolatedWorktree);
    expect(createdTask).toBeDefined();
    const wt = h.store.runtime.worktree(createdTask!.id, null);
    expect(wt).not.toBeNull();
    expect(wt!.path).not.toBe(repoA.repoDir);
    // Main repo dirty edit stayed untouched
    expect(fs.readFileSync(path.join(repoA.repoDir, 'app.ts'), 'utf8')).toBe('export const a = 2;\n');
    expect(fs.readFileSync(path.join(wt!.path, 'app.ts'), 'utf8')).toBe('export const a = 1;\n');
  });

  it('opened solo isolated task shows isolated worktree in FilesView and DiffView, resolves lead links inside worktree, and allows solo merge preview -> merge apply', async () => {
    const repo = createTempGitRepo({ 'hello.ts': 'export const msg = "v0";\n' });
    const h = createKernelTestHarness({ withTempDir: true });
    const created = await h.client.call('task/create', {
      title: '单聊独立工作树',
      projectDir: repo.repoDir,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: 'high' },
      permission: 'auto_edit',
      isolatedWorktree: true,
    });
    const wt = h.store.runtime.worktree(created.task.id, null)!;
    // Lead makes an uncommitted edit in the isolated worktree (and adds a worktree-only file)
    fs.writeFileSync(path.join(wt.path, 'hello.ts'), 'export const msg = "from-isolated";\n');
    fs.writeFileSync(path.join(wt.path, 'iso-only.ts'), 'export const only = true;\n');
    // Lead writes a relative link to the worktree-only file in chat
    h.store.board.appendEvent({
      taskId: created.task.id,
      kind: 'agent_message',
      from: { kind: 'seat', seatId: created.task.leadSeatId },
      body: '已新增 [iso-only.ts](iso-only.ts)。',
      createdAt: Date.now(),
    });

    const user = userEvent.setup();
    render(<App injectedClient={h.client} />);
    await screen.findByRole('heading', { name: '单聊独立工作树' });
    expect(await screen.findByTestId('topbar-isolated-badge')).toHaveTextContent(/独立工作树.*main/);

    // Relative link written by lead resolves against the isolated worktree and opens in FilesView
    const link = await screen.findByTestId('markdown-file-link');
    expect(link).toHaveAttribute('title', path.join(wt.path, 'iso-only.ts'));
    await user.click(link);
    const rootSelect = await screen.findByTestId('files-root-select');
    expect((rootSelect as HTMLSelectElement).value).toBe(wt.path);
    expect(await screen.findByTestId('tree-node-iso-only.ts')).toBeInTheDocument();

    // Diff tab shows 独立工作树 changes (hello.ts + iso-only.ts), hides GitRemoteBar, and allows 合入预览 -> 合入
    await user.click(screen.getByRole('tab', { name: 'Diff' }));
    const wsItem = await screen.findByTestId('delivery-item-workspace');
    expect(wsItem).toHaveTextContent('独立工作树');
    await waitFor(() => expect(screen.getByTestId('workspace-file-count')).toHaveAttribute('data-count', '2'));
    expect(screen.getByTestId('workspace-isolated-hint')).toHaveTextContent('main');
    expect(screen.queryByTestId('git-remote-bar')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('delivery-item-merge'));
    const mergeBtn = await screen.findByTestId('merge-apply-btn');
    await waitFor(() => expect(mergeBtn).not.toBeDisabled());
    await user.click(mergeBtn);

    await waitFor(() => expect(screen.getByText(/已合入 main/)).toBeInTheDocument(), { timeout: 5_000 });
    expect(fs.readFileSync(path.join(repo.repoDir, 'hello.ts'), 'utf8')).toBe('export const msg = "from-isolated";\n');
    expect(fs.readFileSync(path.join(repo.repoDir, 'iso-only.ts'), 'utf8')).toBe('export const only = true;\n');
  });

  it('never falls back to projectDir when an active isolated task lacks a live worktree, and unarchive restores isolated mode', async () => {
    const repo = createTempGitRepo({ 'hello.ts': 'export const msg = "v0";\n' });
    const h = createKernelTestHarness({ withTempDir: true });
    const created = await h.client.call('task/create', {
      title: '可恢复隔离任务',
      projectDir: repo.repoDir,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: 'high' },
      permission: 'auto_edit',
      isolatedWorktree: true,
    });
    const taskId = created.task.id;

    // Missing live worktree on an active isolated task MUST NOT fall back to repo.repoDir
    const missingSnap = { ...created, worktrees: [] };
    expect(leadWorkingDir(missingSnap)).toBeNull();
    expect(workspaceRoots(missingSnap)).toEqual([]);

    // Completed (merged) isolated task may expose main workspace for post-merge inspection
    const completedSnap = { ...created, task: { ...created.task, status: 'completed' as const }, worktrees: [] };
    expect(leadWorkingDir(completedSnap)).toBeNull();
    expect(workspaceRoots(completedSnap)).toEqual([{ path: repo.repoDir, label: '主工作区' }]);

    // Archive (cleans up clean worktree) -> Unarchive rebuilds worktree and UI stays in isolated mode
    await h.client.call('task/archive', { taskId });
    expect(h.store.runtime.worktree(taskId, null)).toBeNull();
    const unarchived = await h.client.call('task/unarchive', { taskId });
    expect(unarchived.status).toBe('active');
    const rebuiltWt = h.store.runtime.worktree(taskId, null)!;
    expect(rebuiltWt).not.toBeNull();

    const user = userEvent.setup();
    render(<App injectedClient={h.client} />);
    await screen.findByRole('heading', { name: '可恢复隔离任务' });
    expect(await screen.findByTestId('topbar-isolated-badge')).toHaveTextContent(/独立工作树.*main/);

    await user.click(screen.getByRole('tab', { name: '文件' }));
    const rootSelect = await screen.findByTestId('files-root-select');
    expect((rootSelect as HTMLSelectElement).value).toBe(rebuiltWt.path);
  });

  it('rebuilds isolated worktree on post-merge follow-up and resets DiffView merge card for round 2 merge', async () => {
    const repo = createTempGitRepo({ 'hello.ts': 'export const msg = "v0";\n' });
    const h = createKernelTestHarness({ withTempDir: true });
    const created = await h.client.call('task/create', {
      title: '二轮合入桌面验证',
      projectDir: repo.repoDir,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: 'high' },
      permission: 'auto_edit',
      isolatedWorktree: true,
    });
    const taskId = created.task.id;
    const wt1 = h.store.runtime.worktree(taskId, null)!;
    fs.writeFileSync(path.join(wt1.path, 'hello.ts'), 'export const msg = "r1";\n');

    const user = userEvent.setup();
    render(<App injectedClient={h.client} />);
    await screen.findByRole('heading', { name: '二轮合入桌面验证' });

    // Round 1 merge in DiffView
    await user.click(screen.getByRole('tab', { name: 'Diff' }));
    await user.click(await screen.findByTestId('delivery-item-merge'));
    const mergeBtn1 = await screen.findByTestId('merge-apply-btn');
    await waitFor(() => expect(mergeBtn1).not.toBeDisabled());
    await user.click(mergeBtn1);
    await waitFor(() => expect(screen.getByText(/已合入 main/)).toBeInTheDocument(), { timeout: 5_000 });
    expect(h.store.tasks.getTask(taskId)?.status).toBe('completed');

    // Follow-up message rebuilds worktree lazily and returns task to active
    await h.client.call('composer/send', {
      taskId,
      text: '第二轮改动',
      mentions: [],
      focusSeatId: null,
      clientMessageId: 'desktop-r2',
    });
    await waitFor(() => expect(h.store.tasks.getTask(taskId)?.status).toBe('active'), { timeout: 5_000 });
    await waitFor(() => expect(h.adapters['claude-code'].sent.length).toBe(1), { timeout: 5_000 });
    const wt2 = h.store.runtime.worktree(taskId, null)!;
    fs.writeFileSync(path.join(wt2.path, 'hello.ts'), 'export const msg = "r2";\n');
    h.adapters['claude-code'].finish(h.adapters['claude-code'].sent[0]!.handle);
    await waitFor(() => expect(h.store.tasks.getSeat(taskId, created.task.leadSeatId)?.runtime).toBe('idle'), { timeout: 5_000 });

    // Timeline renders isolated_worktree_rebuilt process row
    await user.click(screen.getByRole('tab', { name: '对话' }));
    expect(await screen.findByText(/上一轮改动已合入/)).toBeInTheDocument();

    // DiffView MergePreviewCard resets from 已合入 back to ready and applies Round 2 merge
    await user.click(screen.getByRole('tab', { name: 'Diff' }));
    await user.click(await screen.findByTestId('delivery-item-merge'));
    const mergeBtn2 = await screen.findByTestId('merge-apply-btn');
    await waitFor(() => expect(mergeBtn2).not.toBeDisabled(), { timeout: 5_000 });
    await user.click(mergeBtn2);
    await waitFor(() => expect(screen.getByText(/已合入 main/)).toBeInTheDocument(), { timeout: 5_000 });
    expect(fs.readFileSync(path.join(repo.repoDir, 'hello.ts'), 'utf8')).toBe('export const msg = "r2";\n');
  });
});
