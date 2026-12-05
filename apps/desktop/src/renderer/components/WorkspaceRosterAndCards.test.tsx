import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { CommandParams, SeatId, StaffingRow, TaskId } from '@swarmide/shared';
import { App } from '../App';
import { createKernelTestHarness, createTempDir, seedStandardWorkspace, wrapKernelClient } from '../test/kernelTestHarness';
import { ApprovalCard } from './cards/ApprovalCard';
import { SwarmProvider } from '../store/SwarmContext';
import { expandActionDock } from './actionDockTestUtils';

const asTaskId = (s: string) => s as TaskId;
const leadSpec = { backend: 'claude-code' as const, modelId: 'claude-opus-5-5', effort: 'medium' as const };

describe('ApprovalCard, ReviewEscalationCard & Workspace Roster UI contracts', () => {
  it('clamps long commands in ApprovalCard with expand toggle and non-wrapping action buttons', async () => {
    const h = createKernelTestHarness();
    const longCommand = ['cd /repo/packages/kernel', 'cat tsconfig.json | head -20', 'npm run typecheck 2>&1 | tail -3', 'git status --short'].join('\n');
    render(
      <SwarmProvider injectedClient={h.client}>
        <ApprovalCard compact approval={{
          id: 'apr-long' as never, taskId: asTaskId('task-ui-polish'), seatId: 'seat-t1-backend' as SeatId, sessionId: 'sess-1' as never,
          backend: 'claude-code', nativeRequestId: 'req-1', kind: 'command', title: 'Bash: Typecheck', command: longCommand, paths: [],
          cwd: '/repo/packages/kernel', rawInput: { command: longCommand }, hardGate: false, state: 'pending', decidedBy: null, decidedAt: null,
          createdAt: Date.now(), sessionPattern: 'npm run typecheck *', sessionDisabledReason: null,
        }} />
      </SwarmProvider>,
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
    expect(await expandActionDock()).toHaveTextContent('审查升级决策');
    const reopen = await screen.findByRole('button', { name: '退回继续修复' });
    fireEvent.click(reopen);
    fireEvent.click(reopen);
    await waitFor(() => {
      const esc = calls.filter((c) => c.method === 'review/decideEscalation');
      expect(esc).toHaveLength(1);
      expect(esc[0]!.params).toMatchObject({ taskId: seed.taskUiId, decision: 'reopen' });
    });
    await waitFor(() => expect(screen.getByTestId('composer-action-dock')).not.toHaveTextContent('审查升级决策'));
    expect(calls.filter((c) => c.method === 'composer/send')).toHaveLength(0);
  });

  it('syncs workspace hire/dismiss across active tasks (keeping archived isolated) and merges buffered seat/updated over stale task/get', async () => {
    const h = createKernelTestHarness();
    const dir = createTempDir('swarmide-shared-ws-');
    const taskA = await h.client.call('task/create', { title: 'Session A', projectDir: dir, lead: leadSpec, permission: 'auto_edit' });
    const taskB = await h.client.call('task/create', { title: 'Session B', projectDir: dir, lead: leadSpec, permission: 'auto_edit' });
    const taskArch = await h.client.call('task/create', { title: 'Session Archived', projectDir: dir, lead: leadSpec, permission: 'auto_edit' });
    await h.client.call('task/archive', { taskId: taskArch.task.id });
    h.store.touchTask(taskA.task.id, Date.now() + 100);

    let enteredB!: () => void;
    const bStarted = new Promise<void>((r) => { enteredB = r; });
    let releaseB!: () => void;
    const bGate = new Promise<void>((r) => { releaseB = r; });
    let holdOnce = true;
    const { client: racy } = wrapKernelClient(h.client, async (m, p, fb) => {
      if (m === 'task/get' && (p as CommandParams<'task/get'>).taskId === taskB.task.id && holdOnce) {
        holdOnce = false;
        const stale = await fb();
        enteredB();
        await bGate;
        return stale;
      }
      return fb();
    });

    render(<App injectedClient={racy} />);
    await screen.findByText('Session B');
    fireEvent.click(screen.getByText('Session B'));
    await bStarted;

    const row: StaffingRow = {
      handle: '跨窗同步员', charter: { responsibility: 'sync', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
      model: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' }, permission: 'read_only', access: 'read', checks: [], candidateId: null,
    };
    const seq = await h.proposeStaffing(taskA.task.id, '招聘跨窗同步员', [row]);
    await h.client.call('staffing/decide', { taskId: taskA.task.id, proposalSeq: seq, decision: 'approve', rows: [row] });
    expect(await h.client.call('composer/mentionCandidates', { taskId: taskArch.task.id })).toHaveLength(0);

    releaseB();
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Session B' })).toBeInTheDocument();
      expect(screen.getAllByText('跨窗同步员').length).toBeGreaterThanOrEqual(1);
    });

    const candsB = await h.client.call('composer/mentionCandidates', { taskId: taskB.task.id });
    await h.client.call('seat/dismiss', { taskId: taskB.task.id, seatId: candsB[0]!.seatId, discardUnmergedWork: false });
    expect(await h.client.call('composer/mentionCandidates', { taskId: taskA.task.id })).toHaveLength(0);
    expect(await h.client.call('composer/workspaceMentionCandidates', { projectDir: dir })).toHaveLength(0);
  });
});
