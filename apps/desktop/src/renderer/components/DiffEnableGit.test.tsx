import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AbsPath } from '@swarmide/shared';
import { createKernelTestHarness } from '../test/kernelTestHarness';
import { renderWithSwarm } from '../test/componentTestHelpers';
import { DiffView } from './DiffView';

const tempDirs: string[] = [];
function mkTempDir(prefix = 'swarmide-ui-git-init-'): AbsPath {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir as AbsPath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function createTaskInDir(projectDir: AbsPath) {
  const h = createKernelTestHarness();
  const created = await h.client.call('task/create', {
    title: '非 Git 任务',
    projectDir,
    lead: { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: null },
    permission: 'auto_edit',
  });
  return { h, taskId: created.task.id, leadId: created.task.leadSeatId };
}

describe('DiffView: enable Git confirmation flow', () => {
  it('shows enable-Git entry in non-Git empty state, previews exclusions, handles conflict re-preview, and enables Git', async () => {
    const dir = mkTempDir();
    fs.writeFileSync(path.join(dir, 'README.md'), '# demo\n');
    fs.writeFileSync(path.join(dir, '.env'), 'TOKEN=secret\n');
    fs.mkdirSync(path.join(dir, 'node_modules/pkg'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules/pkg/index.js'), 'x\n');

    const { h } = await createTaskInDir(dir);
    const spy = vi.spyOn(h.client, 'call');
    const user = userEvent.setup();

    renderWithSwarm(h.client, <DiffView />);

    // Non-Git empty state with enable-Git button.
    expect(await screen.findByTestId('non-git-empty-state')).toHaveTextContent('尚未启用 Git');
    await user.click(screen.getByTestId('enable-git-open-btn'));

    // Confirmation dialog loads preview and shows included files, credentials, artifacts, and .gitignore.
    expect(await screen.findByTestId('enable-git-dialog')).toBeInTheDocument();
    expect(await screen.findByTestId('enable-git-summary')).toHaveTextContent('1 个文件');
    expect(screen.getByTestId('enable-git-credentials')).toHaveTextContent('.env');
    expect(screen.getByTestId('enable-git-artifacts')).toHaveTextContent('node_modules/');
    expect(screen.getByTestId('enable-git-gitignore')).toHaveTextContent('.env');

    // Modify directory after preview -> clicking confirm reports conflict and offers re-preview.
    fs.writeFileSync(path.join(dir, 'added.txt'), 'changed\n');
    await user.click(screen.getByTestId('enable-git-confirm-btn'));
    expect(await screen.findByTestId('enable-git-error')).toHaveTextContent('发生变化');

    // Re-preview updates summary to 2 files, then confirm succeeds and closes dialog.
    await user.click(screen.getByTestId('enable-git-repreview-btn'));
    await waitFor(() => expect(screen.getByTestId('enable-git-summary')).toHaveTextContent('2 个文件'));
    await user.click(screen.getByTestId('enable-git-confirm-btn'));

    await waitFor(() => expect(screen.queryByTestId('enable-git-dialog')).not.toBeInTheDocument());
    expect(spy.mock.calls.filter(([m]) => m === 'git/initApply')).toHaveLength(2);
    // After enabling Git, non-Git empty state disappears and clean Git workspace state appears.
    await waitFor(() => expect(screen.queryByTestId('non-git-empty-state')).not.toBeInTheDocument());
    expect(fs.existsSync(path.join(dir, '.git'))).toBe(true);
  });

  it('supports enabling Git on an already-inited repo with no commits yet', async () => {
    const dir = mkTempDir('swarmide-ui-unborn-');
    execFileSync('git', ['init', '--template=', dir], { stdio: 'pipe' });
    fs.writeFileSync(path.join(dir, 'index.ts'), 'export const ok = true;\n');

    const { h } = await createTaskInDir(dir);
    const user = userEvent.setup();

    renderWithSwarm(h.client, <DiffView />);

    // Unborn repo has untracked file so it shows the enable-Git banner with button.
    const openBtn = await screen.findByTestId('enable-git-open-btn');
    expect(openBtn).toHaveTextContent('建立初始提交');
    await user.click(openBtn);

    expect(await screen.findByTestId('enable-git-summary')).toHaveTextContent('1 个文件');
    await user.click(screen.getByTestId('enable-git-confirm-btn'));

    await waitFor(() => expect(screen.queryByTestId('enable-git-dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(screen.queryByTestId('enable-git-banner')).not.toBeInTheDocument());
    const sha = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
  });

  it('shows blocked state in dialog when a seat is currently running in the directory', async () => {
    const dir = mkTempDir('swarmide-ui-busy-');
    fs.writeFileSync(path.join(dir, 'app.ts'), 'export const a = 1;\n');

    const { h, taskId, leadId } = await createTaskInDir(dir);
    h.store.tasks.updateSeat(taskId, leadId, { runtime: 'running' });
    const user = userEvent.setup();

    renderWithSwarm(h.client, <DiffView />);
    await user.click(await screen.findByTestId('enable-git-open-btn'));

    expect(await screen.findByTestId('enable-git-blocked')).toHaveTextContent('正在运行中');
    expect(screen.getByTestId('enable-git-confirm-btn')).toBeDisabled();
  });
});
