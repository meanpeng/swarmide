import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ApprovalRequest, BoardEvent, SeatId, TaskId } from '@swarmide/shared';
import { createKernelTestHarness, wrapKernelClient } from '../test/kernelTestHarness';
import { SwarmProvider } from '../store/SwarmContext';
import { ApprovalCard } from './cards/ApprovalCard';
import { ApprovalGroups } from './cards/ApprovalGroups';
import { PermissionNoiseSettings } from './PermissionNoiseSettings';
import { AutoApprovalSummary } from './timeline/AutoApprovalSummary';
import { groupTimelineItems, isMainlineTimelineEvent, summarizeCollabRun } from './timeline/mainline';

const TASK = 'task-ui-polish' as TaskId;

function approval(id: string, over: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    id: id as never, taskId: TASK, seatId: 'seat-t1-backend' as SeatId, sessionId: 'sess' as never, backend: 'claude-code', nativeRequestId: id,
    kind: 'command', title: `Bash: ${id}`, command: `make ${id}`, paths: [], cwd: '/wt', rawInput: { command: `make ${id}` },
    hardGate: false, state: 'pending', decidedBy: null, decidedAt: null, createdAt: 1, sessionPattern: `make ${id} *`, sessionDisabledReason: null, ...over,
  };
}

const wrap = (node: React.ReactNode) => render(<SwarmProvider injectedClient={createKernelTestHarness().client}>{node}</SwarmProvider>);

describe('ApprovalCard wording and reasons', () => {
  it('uses 仅这一次 / 本任务内同类都允许：<pattern>', async () => {
    wrap(<ApprovalCard approval={approval('a1')} />);
    const card = await screen.findByTestId('approval-card-a1');
    expect(card).toHaveTextContent('仅这一次');
    expect(screen.getByRole('button', { name: /本任务内同类都允许：.*make a1 \*/ })).toBeEnabled();
  });

  it('a disabled session button always states why (interpreter / variable / multi-line / non-command)', async () => {
    wrap(<ApprovalCard approval={approval('a2', { sessionPattern: null, sessionDisabledReason: 'python3 可执行任意代码，不可按任务记住' })} />);
    const btn = await screen.findByTestId('allow-session-disabled');
    expect(btn).toBeDisabled();
    expect(screen.getByTestId('session-disabled-reason')).toHaveTextContent('python3 可执行任意代码');
  });

  it('sandbox escape: red badge + explanation, no way to remember it', async () => {
    wrap(<ApprovalCard approval={approval('e1', { sandboxEscape: true, sessionPattern: null, sessionDisabledReason: '沙箱外执行每次都要单独确认，不可按任务记住' })} />);
    expect(await screen.findByTestId('badge-sandbox-escape')).toHaveTextContent('沙箱外执行');
    expect(screen.getByTestId('sandbox-escape-note')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /本任务内同类都允许：/ })).not.toBeInTheDocument();
    expect(screen.getByTestId('session-disabled-reason')).toHaveTextContent('沙箱外执行每次都要单独确认');
  });

  it('network request: red 网络外发 badge', async () => {
    wrap(<ApprovalCard approval={approval('n1', { kind: 'permission_escalation', hardGate: true, networkEgress: true, command: null, sessionPattern: null, title: '沙箱请求联网：example.com' })} />);
    expect(await screen.findByTestId('badge-network-egress')).toBeInTheDocument();
    expect(screen.getByTestId('network-egress-note')).toBeInTheDocument();
  });
});

describe('ApprovalGroups: batch allow', () => {
  it('groups per seat with 全部允许一次; strict items are pinned in a red section and excluded from the batch', async () => {
    const h = createKernelTestHarness();
    const { client, calls } = wrapKernelClient(h.client);
    const list = [
      approval('b1'),
      approval('b2'),
      approval('hard', { hardGate: true, sessionPattern: null }),
      approval('esc', { sandboxEscape: true, sessionPattern: null }),
    ];
    render(
      <SwarmProvider injectedClient={client}>
        <ApprovalGroups approvals={list} />
      </SwarmProvider>,
    );
    const strict = await screen.findByTestId('approval-group-strict');
    expect(strict).toHaveTextContent('必须逐条确认（2）');
    expect(strict.querySelector('[data-testid="approval-card-hard"]')).not.toBeNull();
    expect(strict.querySelector('[data-testid="approval-card-esc"]')).not.toBeNull();
    // strict section is first in DOM order
    const all = screen.getByTestId('approval-groups');
    expect(all.firstElementChild).toBe(strict);

    const batch = screen.getByRole('button', { name: /全部允许一次（2）/ });
    fireEvent.click(batch);
    await waitFor(() => expect(calls.filter((c) => c.method === 'approval/respondBatch')).toHaveLength(1));
    expect(calls.find((c) => c.method === 'approval/respondBatch')?.params).toEqual({
      approvalIds: ['b1', 'b2'],
      decision: { decision: 'allow', scope: 'once' },
    });
  });

  it('no batch button for a single approval', async () => {
    wrap(<ApprovalGroups approvals={[approval('solo')]} />);
    await screen.findByTestId('approval-card-solo');
    expect(screen.queryByRole('button', { name: /全部允许一次/ })).not.toBeInTheDocument();
  });
});

describe('PermissionNoiseSettings', () => {
  it('shows the sandbox switch (default on), the agy full-access note, and saves changes through the kernel', async () => {
    wrap(<PermissionNoiseSettings />);
    const sandbox = await screen.findByTestId('sandbox-fallback-claude-code');
    expect(sandbox).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('agy-full-access-note')).toHaveTextContent('仍可能要求确认');
    fireEvent.click(sandbox);
    await waitFor(() => expect(screen.getByTestId('sandbox-fallback-claude-code')).toHaveAttribute('aria-checked', 'false'));
    const scripts = screen.getByTestId('project-scripts-toggle');
    expect(scripts).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(scripts);
    await waitFor(() => expect(screen.getByTestId('project-scripts-toggle')).toHaveAttribute('aria-checked', 'false'));
  });
});

describe('auto-approval summary on the timeline', () => {
  const ev = (over: Partial<BoardEvent> = {}): BoardEvent => ({
    taskId: TASK, seq: 7 as never, kind: 'system', from: { kind: 'kernel' }, to: [], body: '@后端 本轮自动放行 3 条：沙箱内 2 / 策略 1', refs: [], fromSnapshot: null,
    payload: {
      type: 'auto_approval_summary', seatId: 'seat-1', handle: '后端', sandboxTotal: 2, policyTotal: 1,
      sandbox: [{ command: 'python3 - <<EOF' }, { command: 'npm test' }], policy: [{ command: 'git status', title: 'Bash', reason: '自动编辑：只读排查命令' }],
    },
    turnId: null, createdAt: 1, ...over,
  });

  it('is not mainline (folds into 团队进度), and has its own one-line summary', () => {
    const lead = 'seat-lead' as SeatId;
    expect(isMainlineTimelineEvent(ev(), lead)).toBe(false);
    expect(isMainlineTimelineEvent(ev({ payload: null }), lead)).toBe(true); // ordinary system notes stay in the mainline
    const items = groupTimelineItems([ev()], lead);
    expect(items).toHaveLength(1);
    expect(items[0]!.type).toBe('collab');
    expect(summarizeCollabRun([ev()], (id) => String(id))).toBe('自动放行 3 条命令');
  });

  it('renders one line; the commands and reasons only show when expanded', () => {
    render(<AutoApprovalSummary ev={ev()} isHighlighted={false} />);
    const root = screen.getByTestId('auto-approval-summary');
    expect(root).toHaveTextContent('@后端 自动放行 3 条命令（沙箱内 2 · 按策略 1）');
    expect(root).not.toHaveTextContent('python3 - <<EOF');
    fireEvent.click(screen.getByRole('button', { expanded: false }));
    expect(root).toHaveTextContent('python3 - <<EOF');
    expect(root).toHaveTextContent('npm test');
    expect(root).toHaveTextContent('git status');
    expect(root).toHaveTextContent('自动编辑：只读排查命令');
  });
});
