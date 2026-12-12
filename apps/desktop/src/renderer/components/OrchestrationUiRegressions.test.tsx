import { projectLiveBoardEvent } from '../../../../../packages/kernel/src/rpc/board-feed';
import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AssignmentId, BoardEvent, BoardSeq, SeatId, TaskId } from '@swarmide/shared';
import { App } from '../App';
import { createKernelTestHarness, seedStandardWorkspace, wrapKernelClient } from '../test/kernelTestHarness';
import { buildCommandRequestIndex } from './timeline/commandRequests';

function makeCommandEvent(seq: number, taskId: TaskId, payload: Record<string, unknown>, body = 'raw board body'): BoardEvent {
  return projectLiveBoardEvent({
    taskId,
    seq: seq as BoardSeq,
    kind: 'system',
    from: { kind: 'kernel' },
    fromSnapshot: null,
    to: [],
    turnId: null,
    kernelTurnId: null,
    refs: [],
    body,
    payload: payload as never,
    createdAt: 1_700_000_000_000 + seq * 1000,
  });
}

describe('Orchestration UI regressions (P0 / P1 / P2)', () => {
  it('P0: shows SeatRecoveryBanner for recoverable members even when lead has full_access, while preserving quota todo dedup', async () => {
    const user = userEvent.setup();
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    const { client, emit } = wrapKernelClient(h.client);
    h.store.tasks.updateSeat(seed.taskUiId, seed.leadId, { permission: 'full_access' });
    h.store.tasks.updateSeat(seed.taskUiId, seed.designerId, { runtime: 'failed', statusReason: '503 capacity temporarily overloaded' });
    h.store.tasks.updateSeat(seed.taskUiId, seed.backendId, { runtime: 'quota_blocked', statusReason: '额度耗尽，请切换模型' });

    const retrySpy = vi.spyOn(h.orch, 'retrySeat').mockResolvedValue(undefined as never);
    const modelSpy = vi.spyOn(h.orch, 'setSeatModel').mockResolvedValue(undefined as never);

    render(<App injectedClient={client} />);
    const uiBanner = await screen.findByTestId(`seat-recovery-banner-${seed.designerId}`, {}, { timeout: 5000 });
    expect(uiBanner).toHaveTextContent('503 capacity temporarily overloaded');
    expect(screen.getByTestId(`seat-recovery-banner-${seed.backendId}`)).toHaveTextContent('额度已耗尽');

    // Retry and inline model switch remain wired on the recovery banner
    await user.click(screen.getByTestId(`seat-retry-btn-${seed.designerId}`));
    await waitFor(() => expect(retrySpy).toHaveBeenCalledWith(seed.taskUiId, seed.designerId));
    expect(screen.getByTestId(`seat-switch-model-btn-${seed.designerId}`)).toBeInTheDocument();

    // Pending user-lane quota_blocked gate suppresses the duplicate recovery banner for that seat only
    h.triggerQuotaBlocked(seed.taskUiId, seed.backendId, null);
    const updatedSnap = await h.client.call('task/get', { taskId: seed.taskUiId });
    emit('attention/updated', { taskId: seed.taskUiId, items: updatedSnap.attention });

    await waitFor(() => {
      expect(screen.queryByTestId(`seat-recovery-banner-${seed.backendId}`)).not.toBeInTheDocument();
    });
    expect(screen.getByTestId(`seat-recovery-banner-${seed.designerId}`)).toBeInTheDocument();
    expect(modelSpy).not.toHaveBeenCalled();
  }, 15_000);

  it('P1: BoardView, DiffSidebar, and DeliveryHeader consistently render verifying/arbitrating/needs_user and jump to existing ActionDock card', async () => {
    const user = userEvent.setup();
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: false });
    const now = Date.now();

    // Put 3 assignments in verifying, arbitrating, and needs_user states via kernel projection
    h.store.workflow.updateAssignment(seed.taskUiId, 'asg-ui-5' as AssignmentId, { state: 'verifying' }, now);
    h.store.workflow.updateAssignment(seed.taskUiId, 'asg-ui-2' as AssignmentId, { state: 'arbitrating' }, now);
    h.store.workflow.updateAssignment(seed.taskUiId, 'asg-backend-motion' as AssignmentId, { state: 'needs_user' }, now);

    render(<App injectedClient={h.client} />);
    await screen.findByTestId('context-headline', {}, { timeout: 5000 });

    // Switch to 看板: 5 existing columns preserved, badges match kernel projection
    await user.click(screen.getByRole('tab', { name: '看板' }));
    const col = (id: string) => screen.getByTestId(`board-column-${id}`);
    await screen.findByTestId('delivery-card-asg-ui-5', {}, { timeout: 5000 });
    expect(within(col('working')).getByTestId('delivery-card-asg-ui-5')).toHaveTextContent('检查中');
    expect(within(col('changes_requested')).getByTestId('delivery-card-asg-ui-2')).toHaveTextContent('主控仲裁中');
    expect(within(col('changes_requested')).getByTestId('delivery-card-asg-backend-motion')).toHaveTextContent('等你决定');

    // Open needs_user delivery -> DiffSidebar and DeliveryHeader show consistent labels
    await user.click(screen.getByTestId('delivery-card-asg-backend-motion'));
    const header = await screen.findByTestId('delivery-header', {}, { timeout: 5000 });
    expect(header).toHaveTextContent('等你决定');
    expect(screen.getByTestId('delivery-item-asg-ui-5')).toHaveTextContent('检查中');
    expect(screen.getByTestId('delivery-item-asg-ui-2')).toHaveTextContent('主控仲裁中');
    expect(screen.getByTestId('delivery-item-asg-backend-motion')).toHaveTextContent('等你决定');

    // No second set of decision buttons in DeliveryHeader; only the jump button to ActionDock
    expect(within(header).queryByRole('button', { name: '退回继续修复' })).not.toBeInTheDocument();
    expect(within(header).queryByRole('button', { name: '豁免并接受' })).not.toBeInTheDocument();
    const openDecisionBtn = within(header).getByTestId('delivery-open-decision-btn');
    expect(openDecisionBtn).toHaveTextContent('处理决定');

    // Clicking 处理决定 switches to chat, expands ActionDock, and reuses the existing ReviewEscalationCard
    await user.click(openDecisionBtn);
    const dockBody = await screen.findByTestId('action-dock-body', {}, { timeout: 5000 });
    expect(dockBody).toHaveTextContent('需要你决定');

    // Resolving via the existing ActionDock button clears the pending gate; returning to Diff hides 处理决定
    const decideSpy = vi.spyOn(h.orch, 'decideReviewEscalation');
    await user.click(within(dockBody).getByRole('button', { name: '退回继续修复' }));
    await waitFor(() => expect(decideSpy).toHaveBeenCalledTimes(1));

    await user.click(screen.getByRole('tab', { name: 'Diff' }));
    await waitFor(() => {
      expect(screen.queryByTestId('delivery-open-decision-btn')).not.toBeInTheDocument();
    });
  }, 15_000);

  it('P2-A: anchors delivery_preflight_failed under its typed assignment row and expands structured failure details without body parsing', async () => {
    const user = userEvent.setup();
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    const now = Date.now();

    h.store.board.appendEvent({
      taskId: seed.taskUiId,
      kind: 'handoff',
      from: { kind: 'kernel' },
      body: 'UNRELATED_BODY_TEXT_SHOULD_NOT_AFFECT_CLASSIFICATION',
      payload: {
        type: 'delivery_preflight_failed',
        assignmentId: 'asg-ui-2' as AssignmentId,
        deliverySha: 'abcdef1234567890',
        authorSeatId: seed.designerId,
        reason: 'failed',
        preflight: [
          { command: 'npm run typecheck', status: 'passed', exitCode: 0 },
          { command: 'npm test', status: 'failed', exitCode: 1, output: 'FAIL src/demo.test.ts\nAssertionError: expected 2 to be 1' },
        ],
      },
      createdAt: now,
    });

    render(<App injectedClient={h.client} />);
    await screen.findByTestId('context-headline', {}, { timeout: 5000 });

    // Anchored under the assignment's collab run in mainline view
    const collabRuns = screen.getAllByTestId('collab-run');
    const targetRun = collabRuns.find((el) => el.getAttribute('data-assignment-id') === 'asg-ui-2');
    expect(targetRun).toBeDefined();

    // Expand the assignment collab run -> single expandable preflight failure row
    await user.click(within(targetRun!).getByTestId('collab-run-toggle'));
    const preflightRow = await within(targetRun!).findByTestId('preflight-failed-row');
    expect(preflightRow).toHaveAttribute('data-assignment-id', 'asg-ui-2');
    expect(preflightRow).toHaveTextContent('提审检查未通过');
    expect(preflightRow).toHaveTextContent('1/2 项未通过');

    // Expand the preflight failure row -> structured check failure details and raw output
    await user.click(within(preflightRow).getByRole('button'));
    expect(within(preflightRow).getByTestId('preflight-check-item-1')).toHaveTextContent('npm test');
    expect(within(preflightRow).getByTestId('preflight-check-item-1')).toHaveTextContent('失败');
    expect(within(preflightRow).getByTestId('preflight-check-item-1')).toHaveTextContent('退出码 1');
    expect(within(preflightRow).getByTestId('preflight-check-output-1')).toHaveTextContent('AssertionError: expected 2 to be 1');
  }, 15_000);

  it('P2-B: progressively merges command_request/claim/response across pagination & live arrival, preserves redaction/truncation/raw output & raw EventLog', async () => {
    const user = userEvent.setup();
    const taskId = 'task-cmd-unit' as TaskId;
    const seatId = 'seat-worker' as SeatId;
    const leadId = 'seat-lead' as SeatId;
    const asgId = 'asg-cmd-1' as AssignmentId;

    // 1. Unit proof of pagination / partial records & live arrival progressive merging
    const reqEv = makeCommandEvent(10, taskId, {
      type: 'command_request',
      requestId: 'cmd_prog',
      seatId,
      assignmentId: asgId,
      command: 'npm test -- --run',
      cwd: '/repo/wt',
      reason: 'run tests',
      review: { minScore: 9, scores: null, note: 'safe' },
    });
    const claimEv = makeCommandEvent(15, taskId, {
      type: 'command_claim',
      requestId: 'cmd_prog',
      requestSeq: 10,
      seatId,
      assignmentId: asgId,
      approverSeatId: leadId,
      network: false,
      reason: 'approved',
    });
    const respEv = makeCommandEvent(18, taskId, {
      type: 'command_response',
      requestId: 'cmd_prog',
      requestSeq: 10,
      seatId,
      assignmentId: asgId,
      approverSeatId: leadId,
      decision: 'allow',
      outcome: 'completed',
      network: false,
      reason: 'approved',
      exitCode: 0,
      timedOut: false,
      output: 'TOKEN=[REDACTED]\nok',
    });

    // Partial page (only claim + response loaded; request is on an older page)
    const partial = buildCommandRequestIndex([claimEv, respEv]);
    expect(partial.bundleByPrimarySeq.size).toBe(1);
    const partialBundle = partial.bundleByPrimarySeq.get(15)!;
    expect(partialBundle.request).toBeNull();
    expect(partialBundle.claim?.ev.seq).toBe(15);
    expect(partialBundle.response?.ev.seq).toBe(18);
    expect(partial.secondarySeqToPrimary.get(18)).toBe(15);

    // Older page prepended -> merges cleanly into 1 complete bundle anchored at request.seq
    const full = buildCommandRequestIndex([reqEv, claimEv, respEv]);
    expect(full.bundleByPrimarySeq.size).toBe(1);
    const fullBundle = full.bundleByPrimarySeq.get(10)!;
    expect(fullBundle.request?.ev.seq).toBe(10);
    expect(fullBundle.claim?.ev.seq).toBe(15);
    expect(fullBundle.response?.ev.seq).toBe(18);
    expect(full.secondarySeqToPrimary.get(15)).toBe(10);
    expect(full.secondarySeqToPrimary.get(18)).toBe(10);
    const filtered = buildCommandRequestIndex([reqEv], [respEv, reqEv, claimEv]).bundleByPrimarySeq.get(10)!;
    expect(filtered.response).toBeNull();
    expect(filtered.state).toEqual({ asOfSeq: 18, status: 'completed', exitCode: 0 });

    // 2. End-to-end UI proof: live arrival across turns, redaction + truncation toggle, missing details, and preserved raw EventLog
    const h = createKernelTestHarness();
    const { client, emit } = wrapKernelClient(h.client);
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    const now = Date.now();
    const longOutput = [
      'API_KEY=[REDACTED]',
      ...Array.from({ length: 24 }, (_, i) => `test-line-${i + 1}: passed`),
      'FINAL_VERBATIM_MARKER',
    ].join('\n');

    // Append initial command_request + a second partial command_response whose request was not loaded
    const req1 = h.store.board.appendEvent({
      taskId: seed.taskUiId,
      kind: 'system',
      from: { kind: 'kernel' },
      body: 'raw command_request body',
      payload: {
        type: 'command_request',
        requestId: 'cmd_live_1',
        seatId: seed.designerId,
        assignmentId: 'asg-ui-2' as AssignmentId,
        command: 'npm test',
        cwd: '/tmp/wt-ui',
        reason: '验证修复',
        review: { minScore: 9, scores: null, note: '只读测试命令' },
      },
      createdAt: now,
    });
    h.store.board.appendEvent({
      taskId: seed.taskUiId,
      kind: 'system',
      from: { kind: 'kernel' },
      body: 'raw partial response body',
      payload: {
        type: 'command_response',
        requestId: 'cmd_partial_2',
        requestSeq: 1 as BoardSeq,
        seatId: seed.designerId,
        assignmentId: 'asg-ui-2' as AssignmentId,
        approverSeatId: seed.leadId,
        decision: 'deny',
        outcome: 'denied',
        network: false,
        reason: '不需要联网安装',
        exitCode: null,
        timedOut: false,
        output: '',
      },
      createdAt: now + 100,
    });

    render(<App injectedClient={client} />);
    await screen.findByTestId('context-headline', {}, { timeout: 5000 });

    // Switch to 全部动态 to observe live progressive merging directly
    await user.click(screen.getByRole('button', { name: '全部动态' }));
    const liveRow = await screen.findByTestId('command-request-summary-cmd_live_1');
    expect(liveRow).toHaveTextContent('待主控审批');
    expect(liveRow).toHaveTextContent('npm test');

    // Partial record without command_request explicitly displays missing request details & empty output
    const partialRow = screen.getByTestId('command-request-summary-cmd_partial_2');
    expect(partialRow).toHaveTextContent('主控已拒绝');
    await user.click(within(partialRow).getByRole('button'));
    expect(within(partialRow).getByTestId('command-request-missing-request')).toHaveTextContent('原始命令申请详情缺失');
    expect(within(partialRow).getByTestId('command-request-output-empty')).toHaveTextContent('无输出');

    // Live arrival of command_claim then command_response merges into the SAME single row
    const claim1 = h.store.board.appendEvent({
      taskId: seed.taskUiId,
      kind: 'system',
      from: { kind: 'kernel' },
      body: 'raw command_claim body',
      refs: [req1.seq],
      payload: {
        type: 'command_claim',
        requestId: 'cmd_live_1',
        requestSeq: req1.seq,
        seatId: seed.designerId,
        assignmentId: 'asg-ui-2' as AssignmentId,
        approverSeatId: seed.leadId,
        network: false,
        reason: '允许执行测试',
      },
      createdAt: now + 200,
    });
    emit('board/appended', { event: projectLiveBoardEvent(h.store.board.getEvent(seed.taskUiId, claim1.seq)!) });
    await waitFor(() => expect(screen.getByTestId('command-request-summary-cmd_live_1')).toHaveTextContent('代执行中'));
    expect(screen.getAllByTestId('command-request-summary-cmd_live_1')).toHaveLength(1);

    const resp1 = h.store.board.appendEvent({
      taskId: seed.taskUiId,
      kind: 'system',
      from: { kind: 'kernel' },
      body: 'raw command_response body',
      refs: [req1.seq],
      payload: {
        type: 'command_response',
        requestId: 'cmd_live_1',
        requestSeq: req1.seq,
        seatId: seed.designerId,
        assignmentId: 'asg-ui-2' as AssignmentId,
        approverSeatId: seed.leadId,
        decision: 'allow',
        outcome: 'completed',
        network: false,
        reason: '允许执行测试',
        exitCode: 0,
        timedOut: false,
        output: longOutput,
      },
      createdAt: now + 300,
    });
    emit('board/appended', { event: projectLiveBoardEvent(h.store.board.getEvent(seed.taskUiId, resp1.seq)!) });
    await waitFor(() => expect(screen.getByTestId('command-request-summary-cmd_live_1')).toHaveTextContent('已完成 · 退出码 0'));
    expect(screen.getAllByTestId('command-request-summary-cmd_live_1')).toHaveLength(1);

    // Expand merged row: preserves kernel redaction, truncates long output, and toggles full raw output
    await user.click(within(screen.getByTestId('command-request-summary-cmd_live_1')).getByRole('button'));
    const outputEl = within(screen.getByTestId('command-request-summary-cmd_live_1')).getByTestId('command-request-output');
    expect(outputEl).toHaveAttribute('data-truncated', 'true');
    expect(outputEl).toHaveTextContent('API_KEY=[REDACTED]');
    expect(outputEl).not.toHaveTextContent('FINAL_VERBATIM_MARKER');

    await user.click(within(screen.getByTestId('command-request-summary-cmd_live_1')).getByTestId('command-request-output-toggle'));
    expect(outputEl).not.toHaveAttribute('data-truncated');
    expect(outputEl).toHaveTextContent('FINAL_VERBATIM_MARKER');

    // Raw EventLog preserves all 3 raw events untouched
    await user.click(screen.getByRole('tab', { name: '看板' }));
    await user.click(await screen.findByRole('button', { name: '事件日志' }));
    expect(await screen.findByText('raw command_request body')).toBeInTheDocument();
    expect(screen.getByText('raw command_claim body')).toBeInTheDocument();
    expect(screen.getByText('raw command_response body')).toBeInTheDocument();
  }, 15_000);
});
