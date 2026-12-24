import { describe, expect, it, vi } from 'vitest';
import { fireEvent, act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { BoardEvent, CommandParams, CommandResult, TaskId, TurnId } from '@swarmide/shared';
import { createKernelTestHarness, createTempGitRepo, seedStandardWorkspace, wrapKernelClient } from '../test/kernelTestHarness';
import { bootStandardApp, makeBoardEvent, makeTurnFeedFixtures, renderWithSwarm } from '../test/componentTestHelpers';
import { DiffView } from './DiffView';
import { MergePreviewCard } from './cards/MergePreviewCard';

/** For waits on a diff read by real git processes, which are slow on a busy machine. */
const git = { timeout: 10_000 };

describe('DiffView & MergePreviewCard: git actions, live diff events, task isolation & verification gates', () => {
  it('DiffView supports 2-click git/revert & git/commit; Timeline renders WorkLog Shell/Edit/Read cards', async () => {
    const repo = createTempGitRepo({ 'src/app.ts': 'export const a = 1;\n', 'src/other.ts': 'export const b = 1;\n' });
    repo.writeFile('src/app.ts', 'export const a = 2;\n');
    repo.writeFile('src/other.ts', 'export const b = 2;\n');
    const feed = makeTurnFeedFixtures();
    const { client, user } = await bootStandardApp({
      projectDir: repo.repoDir,
      withoutPendingItems: true,
      overrideCall: async (m, params, fb, { seed }) => {
        if (m === 'turn/steps') return feed.steps(params as CommandParams<'turn/steps'>) as CommandResult<typeof m>;
        if (m === 'board/page') {
          const page = (await fb()) as BoardEvent[];
          const taskId = (params as CommandParams<'board/page'>).taskId as TaskId;
          return [
            ...page,
            feed.event(
              makeBoardEvent({
                taskId,
                seq: 997,
                kind: 'agent_message',
                from: { kind: 'seat', seatId: seed.leadId },
                body: '已完成检查与修改。',
                fromSnapshot: { handle: '主理', modelId: 'claude-opus-5-5', backend: 'claude-code' },
                payload: {
                  steps: [
                    { kind: 'tool', toolCallId: 'r1', name: 'Read', toolKind: 'read', title: '读取 App.tsx', status: 'completed' },
                    { kind: 'tool', toolCallId: 'r2', name: 'Grep', toolKind: 'search', title: '检索 Composer', status: 'completed' },
                    {
                      kind: 'tool',
                      toolCallId: 'e1',
                      name: 'Edit',
                      toolKind: 'edit',
                      title: 'Edit src/app.ts',
                      input: { file_path: 'src/app.ts', old_string: 'const a = 1;', new_string: 'const a = 2;' },
                      status: 'completed',
                    },
                    {
                      kind: 'tool',
                      toolCallId: 'b1',
                      name: 'Bash',
                      toolKind: 'execute',
                      title: 'npm test',
                      input: { command: 'npm test' },
                      output: 'All tests passed',
                      status: 'completed',
                    },
                    { kind: 'text', text: '已完成检查与修改。' },
                  ],
                  turnEnd: { stopReason: 'end_turn', durationMs: 4000 },
                },
                turnId: 'lead-turn' as TurnId,
                createdAt: Date.now(),
              }),
            ),
          ] as CommandResult<typeof m>;
        }
        return fb();
      },
    });
    const spy = vi.spyOn(client, 'call');
    await user.click(await screen.findByTestId('turn-process-toggle'));
    expect(await screen.findByTestId('read-tool-list')).toHaveTextContent('读取 App.tsx');
    expect(screen.getByTestId('tool-card-shell')).toHaveTextContent('$ npm test');
    await user.click(screen.getByTestId('tool-card-edit').querySelector('button')!);
    expect(await screen.findByTestId('code-diff-viewer')).toHaveTextContent('+const a = 2;');

    await user.click(screen.getByRole('tab', { name: 'Diff' }));
    await user.click(await screen.findByTestId('delivery-item-workspace'));
    const revBtn = await screen.findByTestId('git-revert-file-btn', {}, git);
    await user.click(revBtn);
    expect(revBtn).toHaveTextContent('再点确认撤回');
    expect(spy.mock.calls.filter(([m]) => m === 'git/revert')).toHaveLength(0);
    await user.click(revBtn);
    await waitFor(() => expect(spy.mock.calls.filter(([m]) => m === 'git/revert')).toHaveLength(1));

    await user.type(screen.getByTestId('git-commit-bar').querySelector('input')!, 'chore: polish ui');
    await user.click(screen.getByTestId('git-commit-btn'));
    await waitFor(() => expect(spy.mock.calls.filter(([m]) => m === 'git/commit')).toHaveLength(1));
  });

  it('DiffView & MergePreviewCard handle empty previews, out-of-order responses, worktree updates, layout buttons, and verification gate', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });

    let resolveFirst!: (v: unknown) => void;
    let resolveSecond!: (v: unknown) => void;
    let callsCount = 0;
    const { client, emit } = wrapKernelClient(h.client, async (m, _p, fb) => {
      if (m === 'delivery/list') return [] as never;
      if (m === 'merge/preview') {
        callsCount += 1;
        return new Promise((r) => {
          if (callsCount === 1) resolveFirst = r;
          else resolveSecond = r;
        }) as never;
      }
      return fb();
    });

    const user = userEvent.setup();
    const { unmount } = renderWithSwarm(client, <DiffView />);
    await screen.findByTestId('diff-summary');

    const unifiedBtn = screen.getByRole('radio', { name: '统一' });
    const splitBtn = screen.getByRole('radio', { name: '并排' });
    expect(unifiedBtn).toHaveAttribute('aria-checked', 'true');
    await user.click(splitBtn);
    expect(splitBtn).toHaveAttribute('aria-checked', 'true');

    expect(callsCount).toBe(0);
    await user.click(screen.getByTestId('delivery-item-merge'));
    await waitFor(() => expect(callsCount).toBe(1));

    const wt = (await h.client.call('task/get', { taskId: seed.taskUiId })).worktrees[0]!;
    await act(async () => {
      emit('worktree/updated', { worktree: { ...wt, headSha: 'bbb2222' } });
    });
    await waitFor(() => expect(callsCount).toBe(2));

    await act(async () => {
      resolveSecond({
        targetBranch: 'main',
        targetHead: 'aaa1111',
        candidateSha: 'bbb2222',
        diffStat: '1 file changed, 3 insertions(+)',
        diffStats: { files: 1, additions: 3, deletions: 0 },
        checks: [],
      });
    });
    expect(await screen.findByTestId('merge-candidate-sha')).toHaveTextContent('bbb2222');
    expect(screen.getByTestId('merge-apply-btn')).toBeEnabled();
    await act(async () => {
      resolveFirst({
        targetBranch: 'main',
        targetHead: 'aaa1111',
        candidateSha: 'aaa1111',
        diffStat: '',
        diffStats: { files: 0, additions: 0, deletions: 0 },
        checks: [],
      });
    });
    expect(screen.getByTestId('merge-candidate-sha')).toHaveTextContent('bbb2222');
    unmount();

    let verificationStatus: 'pending' | 'running' | 'passed' = 'pending';
    const {
      client: c2,
      emit: emit2,
      calls: calls2,
    } = wrapKernelClient(h.client, async (m, _p, fb) => {
      if (m === 'merge/preview') {
        return {
          targetBranch: 'main',
          targetHead: 'aaa1111',
          candidateSha: 'bbb2222',
          diffStat: '1 file changed, 3 insertions(+)',
          diffStats: { files: 1, additions: 3, deletions: 0 },
          checks: [{ name: 'assignment:one', ok: true }],
          verification: {
            scripts: ['test'],
            status: verificationStatus,
            results: verificationStatus === 'passed' ? [{ command: 'npm run test', status: 'passed', exitCode: 0, output: 'ok' }] : [],
          },
        } as never;
      }
      if (m === 'merge/check') {
        verificationStatus = 'running';
        return { status: 'running' } as never;
      }
      return fb();
    });
    renderWithSwarm(c2, <MergePreviewCard taskId={seed.taskUiId} autoRefresh />);
    const runBtn = await screen.findByRole('button', { name: '运行检查' });
    expect(screen.getByTestId('merge-apply-btn')).toBeDisabled();
    await user.click(runBtn);
    await screen.findByRole('button', { name: '正在检查…' });
    expect(calls2.some((c) => c.method === 'merge/check')).toBe(true);
    verificationStatus = 'passed';
    emit2('merge/checkUpdated', { taskId: seed.taskUiId });
    await waitFor(() => expect(screen.getByTestId('merge-apply-btn')).toBeEnabled());
  });

  it('switching tasks on DiffView clears previous merge preview and prevents cross-task merge/apply', async () => {
    const { seed, calls, user } = await bootStandardApp({
      withoutPendingItems: true,
      overrideCall: async (method, params, fallback, { seed: s }) => {
        if (method === 'merge/preview') {
          const tid = (params as CommandParams<'merge/preview'>).taskId;
          return {
            targetBranch: 'main',
            targetHead: '88dc6ec',
            candidateSha: tid === s.taskUiId ? 'c4f92a1' : '99aa11b',
            diffStat: '1 file changed, 2 insertions(+)',
            diffStats: { files: 1, additions: 2, deletions: 0 },
            checks: [],
          } as CommandResult<typeof method>;
        }
        return fallback();
      },
    });

    await user.click(screen.getByRole('tab', { name: 'Diff' }));
    await user.click(await screen.findByTestId('delivery-item-merge'));
    await waitFor(() => expect(screen.getByTestId('merge-candidate-sha')).toHaveTextContent('c4f92a1'));
    expect(calls.filter((c) => c.method === 'merge/preview' && (c.params as { taskId: string }).taskId === seed.taskUiId)).toHaveLength(1);

    await user.click(screen.getByText('快速排查构建缓存问题'));
    await screen.findByRole('heading', { name: '快速排查构建缓存问题' });
    expect(screen.queryByTestId('merge-candidate-sha')).not.toBeInTheDocument();
    expect(calls.some((c) => c.method === 'merge/preview' && (c.params as { taskId: string }).taskId === seed.taskSoloId)).toBe(false);
    expect(calls.filter((c) => c.method === 'merge/apply')).toHaveLength(0);
  });

  it('Real kernel diff event renders in DiffView and unifiedDiff: null does not wipe existing patch', async () => {
    const { seed, emit, user } = await bootStandardApp({ withoutPendingItems: true });
    emit(
      'engine/event',
      {
        taskId: seed.taskUiId,
        seatId: seed.backendId,
        event: {
          type: 'diff',
          sessionId: 'sess-t1-backend' as never,
          backend: 'codex',
          turnId: null,
          at: Date.now(),
          toolCallId: 'tc-1',
          path: 'src/x.ts',
          unifiedDiff: '@@ -1,1 +1,2 @@\n+export const keepMe = 1;\n',
        },
      },
      601,
    );
    emit(
      'engine/event',
      {
        taskId: seed.taskUiId,
        seatId: seed.ideaId,
        event: {
          type: 'diff',
          sessionId: 'sess-t1-idea' as never,
          backend: 'antigravity',
          turnId: null,
          at: Date.now() + 10,
          toolCallId: 'tc-2',
          path: 'src/x.ts',
          unifiedDiff: null,
        },
      },
      602,
    );

    await user.click(screen.getByRole('tab', { name: 'Diff' }));
    await user.click(await screen.findByTestId('delivery-item-workspace'));
    await waitFor(() => {
      expect(screen.getByText('src/x.ts')).toBeInTheDocument();
      expect(screen.getByTestId('code-diff-viewer').textContent).toContain('export const keepMe = 1;');
    });
  });
});

it('keeps commit selection and comments through refresh and tabs, searches, quotes to the draft', async () => {
  const repo = createTempGitRepo({ 'a.txt': 'a\n', 'b.txt': 'value x\nold\n' });
  repo.writeFile('a.txt', 'abc\n');
  repo.writeFile('b.txt', 'value  x\nneedle needle\n');
  const { user, calls } = await bootStandardApp({ projectDir: repo.repoDir, withoutPendingItems: true });
  await user.keyboard('已有');
  const tab = (name: string) => user.click(screen.getByRole('tab', { name }));
  await tab('Diff');
  await user.click(await screen.findByTestId('delivery-item-workspace', {}, git));
  await user.click(await screen.findByLabelText('提交 a.txt', {}, git));
  await user.click(screen.getByTitle('b.txt'));
  await user.type(screen.getByPlaceholderText(/提交说明/), '保存');
  await user.click(screen.getByLabelText('忽略空白'));
  expect(document.querySelector('[data-new-line="1"]')).toHaveAttribute('data-diff-kind', 'ctx');
  fireEvent.keyDown(window, { metaKey: true, key: 'f' });
  const search = screen.getByLabelText('查找差异');
  await user.type(search, 'needle');
  expect(screen.getByText('1/2')).toBeVisible();
  await user.click(screen.getByText('下一个'));
  expect(screen.getByText('2/2')).toBeVisible();
  fireEvent.keyDown(search, { key: 'Escape' });
  expect(search).not.toBeInTheDocument();
  await user.click(screen.getByTestId('diff-comment-btn-2'));
  await user.type(await screen.findByLabelText('第 2 行评论'), '意见');
  await tab('对话');
  await tab('Diff');
  expect(await screen.findByLabelText('第 2 行评论', {}, git)).toHaveValue('意见');
  expect(screen.getByLabelText('忽略空白')).toBeChecked();
  await user.click(screen.getByText('快速排查构建缓存问题'));
  await screen.findByRole('heading', { name: '快速排查构建缓存问题' });
  expect(screen.queryByDisplayValue('保存')).toBeNull();
  expect(screen.queryByDisplayValue('意见')).toBeNull();
  await user.click(screen.getByText('打开预览，我要调UI'));
  await tab('Diff');
  expect(await screen.findByLabelText('第 2 行评论', {}, git)).toHaveValue('意见');

  repo.writeFile('b.txt', 'value  x\nneedle needle\nnext\n');
  fireEvent.focus(window);
  fireEvent.focus(window);
  await waitFor(() => expect(screen.getByTestId('code-diff-viewer')).toHaveTextContent('next'), git);
  expect(screen.getByLabelText('第 2 行评论')).toHaveValue('意见');
  expect(screen.getByPlaceholderText(/提交说明/)).toHaveValue('保存');
  expect(screen.getByLabelText('提交 a.txt')).not.toBeChecked();
  await user.click(screen.getByTestId('diff-comment-send'));
  await tab('对话');
  expect(screen.getByTestId('composer-editor')).toHaveTextContent(/已有.*b.txt.*needle needle.*意见/);
  expect(calls.some((c) => c.method === 'composer/send')).toBe(false);
});
