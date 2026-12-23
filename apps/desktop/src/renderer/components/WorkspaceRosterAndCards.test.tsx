import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { CommandParams, TaskId } from '@swarmide/shared';
import { App } from '../App';
import { createKernelTestHarness, createTempDir, seedStandardWorkspace, wrapKernelClient } from '../test/kernelTestHarness';
import { ApprovalCard } from './cards/ApprovalCard';
import { pageDockTo } from './actionDockTestUtils';
import { createDeferred, makeApprovalRequest, makeStaffingRow, renderWithSwarm } from '../test/componentTestHelpers';

const leadSpec = { backend: 'claude-code' as const, modelId: 'claude-opus-5-5', effort: 'medium' as const };

describe('ApprovalCard, ReviewEscalationCard & Workspace Roster UI contracts', () => {
  it('clamps long commands in ApprovalCard with expand toggle and non-wrapping action buttons', async () => {
    const h = createKernelTestHarness();
    const longCommand = [
      'cd /repo/packages/kernel',
      'cat tsconfig.json | head -20',
      'npm run typecheck 2>&1 | tail -3',
      'git status --short',
    ].join('\n');
    renderWithSwarm(
      h.client,
      <ApprovalCard
        inDock
        approval={makeApprovalRequest('apr-long', {
          taskId: 'task-ui-polish' as TaskId,
          sessionId: 'sess-1' as never,
          nativeRequestId: 'req-1',
          title: 'Bash: Typecheck',
          command: longCommand,
          cwd: '/repo/packages/kernel' as never,
          rawInput: { command: longCommand },
          createdAt: Date.now(),
          sessionPattern: 'npm run typecheck *',
        })}
      />,
    );

    const codeEl = (await screen.findByTestId('approval-card-apr-long')).querySelector('code')!;
    expect(codeEl.className).toContain('line-clamp-3');
    fireEvent.click(screen.getByRole('button', { name: '展开完整命令' }));
    expect(codeEl.className).toContain('whitespace-pre-wrap');
    expect(screen.getByRole('button', { name: '收起命令' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '仅这一次' }).className).toContain('whitespace-nowrap');
    expect(screen.getByRole('button', { name: /本任务内同类都允许/ }).className).toContain('max-w-[280px]');
  });

  it('resolves review_escalation once via review/decideEscalation and removes it from ActionDock', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h);
    const { client, calls } = wrapKernelClient(h.client);
    render(<App injectedClient={client} />);
    const reopen = await pageDockTo((dock) => within(dock).queryByRole('button', { name: '退回继续修复' }));
    expect(screen.getByTestId('composer-action-dock')).toHaveTextContent('需要你决定');
    fireEvent.click(reopen);
    fireEvent.click(reopen);
    await waitFor(() => {
      const esc = calls.filter((c) => c.method === 'review/decideEscalation');
      expect(esc).toHaveLength(1);
      expect(esc[0]!.params).toMatchObject({ taskId: seed.taskUiId, decision: 'reopen' });
    });
    await waitFor(() => expect(screen.getByTestId('composer-action-dock')).not.toHaveTextContent('需要你决定'));
    expect(calls.filter((c) => c.method === 'composer/send')).toHaveLength(0);
  });

  it('syncs workspace hire/dismiss across active tasks (keeping archived isolated) and merges buffered seat/updated over stale task/get', async () => {
    const h = createKernelTestHarness();
    const dir = createTempDir('swarmide-shared-ws-');
    const taskA = await h.client.call('task/create', { title: 'Session A', projectDir: dir, lead: leadSpec, permission: 'auto_edit' });
    const taskB = await h.client.call('task/create', { title: 'Session B', projectDir: dir, lead: leadSpec, permission: 'auto_edit' });
    const taskArch = await h.client.call('task/create', {
      title: 'Session Archived',
      projectDir: dir,
      lead: leadSpec,
      permission: 'auto_edit',
    });
    await h.client.call('task/archive', { taskId: taskArch.task.id });
    h.store.tasks.touchTask(taskA.task.id, Date.now() + 100);

    const enteredB = createDeferred<void>();
    const bGate = createDeferred<void>();
    let holdOnce = true;
    const { client: racy } = wrapKernelClient(h.client, async (m, p, fb) => {
      if (m === 'task/get' && (p as CommandParams<'task/get'>).taskId === taskB.task.id && holdOnce) {
        holdOnce = false;
        const stale = await fb();
        enteredB.resolve();
        await bGate.promise;
        return stale;
      }
      return fb();
    });

    render(<App injectedClient={racy} />);
    await screen.findByText('Session B');
    fireEvent.click(screen.getByText('Session B'));
    await enteredB.promise;

    const row = makeStaffingRow('跨窗同步员', {
      charter: { responsibility: 'sync', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
    });
    const seq = await h.proposeStaffing(taskA.task.id, '招聘跨窗同步员', [row]);
    await h.client.call('staffing/decide', { taskId: taskA.task.id, proposalSeq: seq, decision: 'approve', rows: [row] });
    expect(await h.client.call('composer/mentionCandidates', { taskId: taskArch.task.id })).toHaveLength(0);

    bGate.resolve();
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Session B' })).toBeInTheDocument();
      expect(screen.getByTestId('idle-seats-toggle')).toHaveTextContent('闲置历史成员 (1)');
    });
    fireEvent.click(screen.getByTestId('idle-seats-toggle'));
    expect(screen.getAllByText('跨窗同步员').length).toBeGreaterThanOrEqual(1);

    const candsB = await h.client.call('composer/mentionCandidates', { taskId: taskB.task.id });
    await h.client.call('seat/dismiss', { taskId: taskB.task.id, seatId: candsB[0]!.seatId, discardUnmergedWork: false });
    expect(await h.client.call('composer/mentionCandidates', { taskId: taskA.task.id })).toHaveLength(0);
    expect(await h.client.call('composer/workspaceMentionCandidates', { projectDir: dir })).toHaveLength(0);
  });
});
