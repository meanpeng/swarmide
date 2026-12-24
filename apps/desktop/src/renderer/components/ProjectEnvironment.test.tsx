import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AbsPath } from '@swarmide/shared';
import { createKernelTestHarness, createTempGitRepo } from '../test/kernelTestHarness';
import { makeStaffingRow, OpenDrawerHelper, openSeatDrawer, renderWithSwarm } from '../test/componentTestHelpers';
import { SeatDrawer } from './SeatDrawer';
import { SettingsView } from './SettingsView';

async function setup() {
  const { repoDir: dir } = createTempGitRepo({ '.gitignore': '.env.local\nlocal/\n', 'package-lock.json': '{}', 'README.md': 'x' });
  fs.writeFileSync(path.join(dir, '.env.local'), 'API_KEY=ui-only-value-0815\n');
  const h = createKernelTestHarness({
    withTempDir: true,
    orchestratorOptions: { environmentConfine: (argv) => ({ argv }) },
  });
  const { task } = await h.client.call('task/create', {
    title: 'env',
    projectDir: dir as AbsPath,
    lead: { backend: 'claude-code', modelId: 'm', effort: null },
    permission: 'auto_edit',
  });
  return { h, dir, task, user: userEvent.setup() };
}

describe('项目环境', () => {
  it('adopts a suggestion on click only, explains a refused file, and saves', async () => {
    const { h, dir, user } = await setup();
    renderWithSwarm(h.client, <SettingsView />);
    await user.click(await screen.findByTestId('settings-nav-environment'));
    const command = await screen.findByTestId('project-env-command');
    expect(command).toHaveValue('');
    expect(screen.getByTestId('project-env-disclosure')).toHaveTextContent(/成员能读到全部内容.*模型服务/);
    expect(screen.getByTestId('project-env-save')).toBeDisabled();
    expect(screen.getByTestId('project-env-trial')).toBeDisabled();

    await user.click(screen.getByTestId('project-env-suggestion-package-lock.json'));
    expect(command).toHaveValue('npm ci');
    await expect(h.client.call('projectEnv/get', { projectDir: dir as AbsPath })).resolves.toMatchObject({ config: { initCommand: '' } });

    await user.click(screen.getByTestId('project-env-candidate-.env.local'));
    const files = screen.getByTestId('project-env-files');
    expect(files).toHaveValue('.env.local');
    await user.type(files, '\nREADME.md');
    await user.click(screen.getByTestId('project-env-save'));
    expect(await screen.findByTestId('project-env-feedback')).toHaveTextContent(/README\.md.*已被 Git 跟踪/);
    expect(files).toHaveValue('.env.local\nREADME.md');

    await user.clear(files);
    await user.type(files, '.env.local');
    await user.click(screen.getByTestId('project-env-save'));
    await waitFor(async () =>
      expect(await h.client.call('projectEnv/get', { projectDir: dir as AbsPath })).toMatchObject({
        config: { initCommand: 'npm ci', files: ['.env.local'] },
      }),
    );
    await waitFor(() => expect(screen.getByTestId('project-env-trial')).toHaveTextContent(/^试运行$/));
    expect(screen.queryByTestId('project-env-feedback')).not.toBeInTheDocument();
  });

  it('runs a trial, shows why it failed, and succeeds after a fix', async () => {
    const { h, user } = await setup();
    renderWithSwarm(h.client, <SettingsView />);
    await user.click(await screen.findByTestId('settings-nav-environment'));
    const command = await screen.findByTestId('project-env-command');
    await user.type(command, 'echo broken; exit 4');
    await user.click(screen.getByTestId('project-env-trial'));
    const view = await screen.findByTestId('project-env-trial-run');
    await waitFor(() => expect(view).toHaveAttribute('data-status', 'failed'), { timeout: 8_000 });
    expect(view).toHaveTextContent(/初始化失败.*秒.*退出码 4/);
    expect(view).toHaveTextContent('broken');

    await user.clear(command);
    await user.type(command, 'echo fixed');
    await user.click(screen.getByTestId('project-env-trial'));
    await waitFor(() => expect(screen.getByTestId('project-env-trial-run')).toHaveAttribute('data-status', 'ready'), { timeout: 8_000 });
  });

  it('shows a member failure in the drawer and retries it', async () => {
    const { h, dir, task, user } = await setup();
    await h.client.call('projectEnv/set', { projectDir: dir as AbsPath, initCommand: 'echo first try; test -f ../ok', files: [] });
    const proposalSeq = await h.proposeStaffing(task.id, 'hire', [makeStaffingRow('dev', { access: 'write', checks: [] })]);
    const { seats } = await h.client.call('staffing/decide', { taskId: task.id, proposalSeq, decision: 'approve' });
    const wt = h.store.runtime.worktree(task.id, seats[0]!.id)!.path;
    renderWithSwarm(
      h.client,
      <>
        <OpenDrawerHelper handle="dev" />
        <SeatDrawer />
      </>,
    );
    const drawer = await openSeatDrawer(user);
    const view = await within(drawer).findByTestId('seat-environment-run-view');
    await waitFor(() => expect(view).toHaveAttribute('data-status', 'failed'), { timeout: 8_000 });
    expect(view).toHaveTextContent('first try');
    const retry = within(drawer).getByTestId('seat-environment-run');
    expect(retry).toHaveTextContent('重试');
    fs.writeFileSync(path.join(wt, '../ok'), '');
    await waitFor(() => expect(h.store.tasks.getSeat(task.id, seats[0]!.id)!.runtime).toBe('idle'));
    await user.click(retry);
    await waitFor(() => expect(within(drawer).getByTestId('seat-environment-run-view')).toHaveAttribute('data-status', 'ready'), {
      timeout: 8_000,
    });
    expect(within(drawer).getByTestId('seat-environment-run')).toHaveTextContent('重新初始化');
  });
});
