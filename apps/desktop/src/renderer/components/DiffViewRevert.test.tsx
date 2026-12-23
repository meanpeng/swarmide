import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { GitWorkspaceStatus } from '@swarmide/shared';
import { describe, expect, it } from 'vitest';
import { createKernelTestHarness, seedStandardWorkspace, wrapKernelClient } from '../test/kernelTestHarness';
import { makeBoardEvent, renderWithSwarm } from '../test/componentTestHelpers';
import { DiffView } from './DiffView';
import { useSwarmSelector } from '../store/SwarmContext';

function Notices() {
  const notices = useSwarmSelector((s) => s.notices);
  return (
    <ul>
      {notices.map((n) => (
        <li key={n.id}>{n.message}</li>
      ))}
    </ul>
  );
}

const status = (fingerprint: string, unifiedDiff: string | null = null): GitWorkspaceStatus => ({
  isGitRepo: true,
  branch: 'main',
  headSha: 'abc',
  totalFiles: 1,
  rawDiffStat: '',
  files: [{ path: 'a.ts', status: 'modified', staged: false, additions: 1, deletions: 0, unifiedDiff, fingerprint }],
});
const conflict = () => Object.assign(new Error('file changed'), { code: 'conflict' });

async function setup(onRevert: (params: { expectedFingerprint?: string }) => Promise<unknown>, large = false) {
  const h = createKernelTestHarness();
  const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
  const state = {
    fingerprint: 'fp-1',
    gitDiff: null as string | null,
    statusCalls: 0,
    commits: [] as unknown[],
    reverts: [] as Array<{ path: string; expectedFingerprint?: string }>,
  };
  const { client, emit } = wrapKernelClient(h.client, ((method: string, params: never, fallback: () => Promise<unknown>) => {
    if (method === 'git/status') {
      state.statusCalls++;
      const git = status(state.fingerprint, state.gitDiff);
      if (large) {
        git.files.push({ ...git.files[0]!, path: 'b.ts' });
        git.totalFiles = 81;
      }
      return Promise.resolve(git);
    }
    if (method === 'git/commit') {
      state.commits.push(params);
      return Promise.resolve({ summary: 'ok' });
    }
    if (method === 'git/revert') {
      state.reverts.push(params);
      return onRevert(params);
    }
    if (method === 'delivery/list') return Promise.resolve([]);
    return fallback();
  }) as never);
  const user = userEvent.setup();
  renderWithSwarm(
    client,
    <>
      <DiffView />
      <Notices />
    </>,
  );
  await user.click(await screen.findByTestId('delivery-item-workspace', {}, { timeout: 4000 }));
  return { state, user, emit, seed };
}

describe('DiffView file revert fingerprint guard', () => {
  it('selects only visible Git paths for partial commits, counts hidden paths for all and guards IME', async () => {
    const { state, user } = await setup(async () => ({ ok: true }), true);
    const input = await screen.findByPlaceholderText('提交说明，会包含这 81 个文件');
    expect(screen.getByText('共 81 个，仅展示前 2 个')).toBeInTheDocument();
    await user.type(input, '说明');
    fireEvent.keyDown(input, { key: 'Enter', metaKey: true, isComposing: true });
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true, keyCode: 229 });
    expect(state.commits).toHaveLength(0);
    await user.click(screen.getByLabelText('提交 a.ts'));
    expect(input).toHaveAttribute('placeholder', '提交说明，会包含这 1 个文件');
    await user.click(screen.getByTestId('git-commit-btn'));
    expect(state.commits[0]).toMatchObject({ paths: ['b.ts'] });
    await user.type(input, '全部');
    fireEvent.keyDown(input, { key: 'Enter', metaKey: true });
    expect(state.commits).toHaveLength(2);
    expect(state.commits[1]).not.toHaveProperty('paths');
  });

  it('sends the fingerprint locked when the revert was armed', async () => {
    const { state, user } = await setup(async () => ({ ok: true }));
    await user.click(await screen.findByTestId('git-revert-file-btn'));
    expect(screen.getByTestId('git-revert-file-btn')).toHaveTextContent('再点确认撤回');
    await user.click(screen.getByTestId('git-revert-file-btn'));
    await waitFor(() => expect(state.reverts).toHaveLength(1));
    expect(state.reverts[0]).toMatchObject({ path: 'a.ts', expectedFingerprint: 'fp-1' });
    expect(await screen.findByText(/已还原文件变更：a\.ts/)).toBeInTheDocument();
  });

  it('cancels on conflict, refreshes git status and requires a fresh confirmation with the new fingerprint', async () => {
    let first = true;
    const { state, user } = await setup(async () => {
      if (!first) return { ok: true };
      first = false;
      state.fingerprint = 'fp-2';
      throw conflict();
    });
    await user.click(await screen.findByTestId('git-revert-file-btn'));
    const statusBefore = state.statusCalls;
    await user.click(screen.getByTestId('git-revert-file-btn'));
    expect(await screen.findByText(/在确认期间已发生变化，已刷新状态，请核对后重新确认/)).toBeInTheDocument();
    await waitFor(() => expect(state.statusCalls).toBeGreaterThan(statusBefore));
    expect(state.reverts).toEqual([{ projectDir: expect.any(String), path: 'a.ts', expectedFingerprint: 'fp-1' }]);
    expect(screen.queryByText(/已还原文件变更/)).toBeNull();

    // Back to unarmed: the first click only re-arms against the refreshed fingerprint.
    await waitFor(() => expect(screen.getByTestId('git-revert-file-btn')).toHaveTextContent('撤回文件'));
    await user.click(screen.getByTestId('git-revert-file-btn'));
    expect(state.reverts).toHaveLength(1);
    await user.click(screen.getByTestId('git-revert-file-btn'));
    await waitFor(() => expect(state.reverts).toHaveLength(2));
    expect(state.reverts[1]).toMatchObject({ expectedFingerprint: 'fp-2' });
  });

  it('previews and pins the git/status record even when an agent-captured patch exists for the same path', async () => {
    const { state, user, emit, seed } = await setup(async () => ({ ok: true }));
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
          path: 'a.ts',
          unifiedDiff: '@@ -1,1 +1,1 @@\n-old\n+capturedVersionA\n',
        },
      },
      901,
    );
    state.fingerprint = 'fp-B';
    state.gitDiff = '@@ -1,1 +1,1 @@\n-old\n+workspaceVersionB\n';
    await user.click(screen.getByRole('button', { name: /刷新变更/ }));
    await waitFor(() => expect(document.body).toHaveTextContent('workspaceVersionB'));
    expect(document.body).not.toHaveTextContent('capturedVersionA');
    await user.click(screen.getByTestId('git-revert-file-btn'));
    await user.click(screen.getByTestId('git-revert-file-btn'));
    await waitFor(() => expect(state.reverts).toHaveLength(1));
    expect(state.reverts[0]).toMatchObject({ path: 'a.ts', expectedFingerprint: 'fp-B' });
  });
});

it('coalesces turn and merge refresh, deferring window focus while revert is armed', async () => {
  const { state, user, emit, seed } = await setup(async () => ({ ok: true }));
  const initial = state.statusCalls;
  const event = (seq: number) =>
    makeBoardEvent({
      taskId: seed.taskUiId,
      kind: 'system',
      seq,
      payload: { type: 'merge_applied', mergedSha: 'abc', candidateSha: 'def' },
    });
  emit(
    'board/appended',
    {
      event: makeBoardEvent({
        taskId: seed.taskUiId,
        seq: 550,
        kind: 'agent_message',
        payload: { type: 'turn_message', parts: [], turnEnd: { stopReason: 'end_turn', durationMs: 100 } },
      }),
    },
    900,
  );
  await waitFor(() => expect(state.statusCalls).toBe(initial + 1));
  emit('board/appended', { event: event(551) }, 901);
  emit('board/appended', { event: event(552) }, 902);
  await waitFor(() => expect(state.statusCalls).toBe(initial + 2));
  await user.click(screen.getByTestId('git-revert-file-btn'));
  fireEvent.focus(window);
  await new Promise((r) => setTimeout(r, 360));
  expect(state.statusCalls).toBe(initial + 2);
  expect(screen.getByTestId('git-revert-file-btn')).toHaveTextContent('再点确认撤回');
});
