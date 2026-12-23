import { projectLiveBoardEvent } from '../../../../../packages/kernel/src/rpc/board-feed';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AssignmentId, BoardEvent, BoardSeq, ReviewEscalationPayload, SeatId, TaskId, TurnId } from '@swarmide/shared';
import { App } from '../App';
import { createKernelTestHarness, seedStandardWorkspace, wrapKernelClient, type KernelTestHarness } from '../test/kernelTestHarness';
import { groupTimelineItems } from './timeline/mainline';
import { buildCommandRequestIndex, groupWithCommandResults } from './timeline/commandRequests';

type Harness = KernelTestHarness;

function appendSystem(h: Harness, taskId: TaskId, body: string, payload: Record<string, unknown>, createdAt: number) {
  return h.store.board.appendEvent({ taskId, kind: 'system', from: { kind: 'kernel' }, body, payload, createdAt });
}

function commandPayloads(requestId: string, seatId: SeatId, leadId: SeatId, assignmentId: string) {
  const base = { requestId, seatId, assignmentId: assignmentId as AssignmentId };
  return {
    request: {
      type: 'command_request',
      ...base,
      command: 'npm test',
      cwd: '/tmp/wt-ui',
      reason: '验证修复',
      review: { minScore: 9, scores: null, note: '只读' },
    },
    claim: (requestSeq: number) => ({
      type: 'command_claim',
      ...base,
      requestSeq,
      approverSeatId: leadId,
      network: false,
      reason: '允许执行测试',
    }),
    response: (requestSeq: number, extra: Record<string, unknown> = {}) => ({
      type: 'command_response',
      ...base,
      requestSeq,
      approverSeatId: leadId,
      decision: 'allow',
      outcome: 'completed',
      network: false,
      reason: '允许执行测试',
      exitCode: 0,
      timedOut: false,
      output: 'ONLY_ONE_RAW_OUTPUT',
      ...extra,
    }),
  };
}

const emitAppended = (h: Harness, emit: ReturnType<typeof wrapKernelClient>['emit'], taskId: TaskId, seq: BoardSeq) =>
  emit('board/appended', { event: projectLiveBoardEvent(h.store.board.getEvent(taskId, seq)!) });

const leadSegment = (h: Harness, taskId: TaskId, leadId: SeatId, body: string, createdAt: number, turnEnd?: boolean) =>
  h.store.board.appendEvent({
    taskId,
    kind: 'agent_message',
    from: { kind: 'seat', seatId: leadId },
    fromSnapshot: { handle: '主理', modelId: 'claude-opus-5-5', backend: 'claude-code' },
    body,
    kernelTurnId: 'kt_lead-run',
    turnId: 'turn-lead-run' as TurnId,
    createdAt,
    payload: {
      type: 'turn_message',
      hasSteps: false,
      parts: [],
      segment: true,
      ...(turnEnd ? { turnEnd: { stopReason: 'end_turn', durationMs: 4000 } } : {}),
    },
  });

describe('Orchestration UI follow-ups', () => {
  // Timeline mode (sessionStorage) and dock expansion (localStorage) persist; every case starts from defaults.
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it('1+5: loads the original request through real board paging, keeps one expanded card, and keeps distinct claim/response reasons', async () => {
    const user = userEvent.setup();
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    const { client, calls } = wrapKernelClient(h.client);
    const now = Date.now();
    const p = commandPayloads('cmd_paged', seed.designerId, seed.leadId, 'asg-ui-2');

    const req = appendSystem(h, seed.taskUiId, 'raw paged request', p.request, now);
    // Push the request out of the initial 200-event window with member-to-member chatter (folded off mainline).
    for (let i = 0; i < 230; i++) {
      h.store.board.appendEvent({
        taskId: seed.taskUiId,
        kind: 'agent_message',
        from: { kind: 'seat', seatId: seed.backendId },
        to: [seed.designerId],
        fromSnapshot: { handle: '后端大师', modelId: 'gpt-6.2-astra', backend: 'codex' },
        body: `filler ${i}`,
        createdAt: now + i + 1,
      } as never);
    }
    appendSystem(h, seed.taskUiId, 'raw paged claim', p.claim(req.seq), now + 400);
    appendSystem(
      h,
      seed.taskUiId,
      'raw paged response',
      p.response(req.seq, {
        outcome: 'unknown',
        exitCode: null,
        output: '',
        reason: '内核在代执行期间停止，执行结果不明；该命令不会再次执行。',
      }),
      now + 500,
    );

    render(<App injectedClient={client} />);
    await screen.findByTestId('context-headline', {}, { timeout: 5000 });

    const run = () => screen.getAllByTestId('collab-run').find((el) => el.getAttribute('data-assignment-id') === 'asg-ui-2')!;
    await waitFor(() => expect(run()).toBeDefined(), { timeout: 5000 });
    await user.click(within(run()).getByTestId('collab-run-toggle'));
    const partial = await screen.findByTestId('command-request-summary-cmd_paged');
    await user.click(within(partial).getByRole('button', { name: /命令申请/ }));
    expect(within(partial).getByTestId('command-request-missing-request')).toBeInTheDocument();

    // 5: approval reason (claim) and recovery note (response) are both kept, each once.
    const reasons = within(partial)
      .getAllByTestId('command-request-reason')
      .map((el) => el.textContent);
    expect(reasons).toEqual(['审批理由：允许执行测试', '恢复说明：内核在代执行期间停止，执行结果不明；该命令不会再次执行。']);

    // 1: keyboard-trigger the load entry; it pages older history through board/page with a beforeSeq cursor.
    const load = within(partial).getByTestId('command-request-load-request');
    expect(load).toHaveTextContent(`加载原申请 #${req.seq}`);
    load.focus();
    await user.keyboard('{Enter}');

    await waitFor(
      () => {
        const cards = screen.getAllByTestId('command-request-summary-cmd_paged');
        expect(cards).toHaveLength(1);
        expect(within(cards[0]!).queryByTestId('command-request-missing-request')).not.toBeInTheDocument();
      },
      { timeout: 5000 },
    );
    expect(calls.some((c) => c.method === 'board/page' && typeof (c.params as { beforeSeq?: number }).beforeSeq === 'number')).toBe(true);
    const merged = screen.getByTestId('command-request-summary-cmd_paged');
    expect(merged).toHaveAttribute('data-state', 'open');
    expect(merged).toHaveTextContent('npm test');
    expect(merged).toHaveTextContent('理由：验证修复');
  }, 20_000);

  it('5: identical claim/response reasons render once', async () => {
    const user = userEvent.setup();
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    const now = Date.now();
    const p = commandPayloads('cmd_same', seed.designerId, seed.leadId, 'asg-ui-2');
    const req = appendSystem(h, seed.taskUiId, 'raw', p.request, now);
    appendSystem(h, seed.taskUiId, 'raw', p.claim(req.seq), now + 1);
    appendSystem(h, seed.taskUiId, 'raw', p.response(req.seq), now + 2);

    render(<App injectedClient={h.client} />);
    await screen.findByTestId('context-headline', {}, { timeout: 5000 });
    await user.click(screen.getByRole('button', { name: '全部动态' }));
    const card = await screen.findByTestId('command-request-summary-cmd_same');
    await user.click(within(card).getByRole('button', { name: /命令申请/ }));
    expect(
      within(card)
        .getAllByTestId('command-request-reason')
        .map((el) => el.textContent),
    ).toEqual(['审批理由：允许执行测试']);
  }, 15_000);

  it('5 (recovery): the kernel startup recovery receipt shows the approval reason and the recovery note on the same card', async () => {
    const user = userEvent.setup();
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    const now = Date.now();
    const p = commandPayloads('cmd_recover', seed.designerId, seed.leadId, 'asg-ui-2');
    const req = appendSystem(h, seed.taskUiId, 'raw', p.request, now);
    appendSystem(h, seed.taskUiId, 'raw', p.claim(req.seq), now + 1);

    render(<App injectedClient={h.client} />);
    await screen.findByTestId('context-headline', {}, { timeout: 5000 });
    await user.click(screen.getByRole('button', { name: '全部动态' }));
    expect(await screen.findByTestId('command-request-summary-cmd_recover')).toHaveTextContent('代执行中');

    // Real kernel path: a claim without a result at startup is answered as `unknown`, never re-run.
    act(() => h.orch.commandRequests.reconcileOnStartup());
    await waitFor(() => expect(screen.getByTestId('command-request-summary-cmd_recover')).toHaveTextContent('执行结果未知'));
    const card = screen.getByTestId('command-request-summary-cmd_recover');
    await user.click(within(card).getByRole('button', { name: /命令申请/ }));
    const reasons = within(card)
      .getAllByTestId('command-request-reason')
      .map((el) => el.textContent ?? '');
    expect(reasons[0]).toBe('审批理由：允许执行测试');
    expect(reasons[1]).toMatch(/^恢复说明：内核在代执行期间停止/);
    expect(reasons).toHaveLength(2);
    expect(screen.getAllByTestId('command-request-summary-cmd_recover')).toHaveLength(1);
  }, 15_000);

  it('2: review_request rows reuse the check detail list for passed / timed out / unavailable checks and keep the submission note', async () => {
    const user = userEvent.setup();
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    h.store.board.appendEvent({
      taskId: seed.taskUiId,
      kind: 'review_request',
      from: { kind: 'seat', seatId: seed.designerId },
      to: [seed.reviewerId],
      fromSnapshot: { handle: '前端设计师', modelId: 'claude-opus-5-5', backend: 'claude-code' },
      body: '提交第 2 轮审查（abcdef1）：SUBMISSION_NOTE_KEPT',
      createdAt: Date.now(),
      payload: {
        type: 'review_request',
        assignmentId: 'asg-ui-2',
        title: '卡片展开/收起动效',
        round: 2,
        deliverySha: 'abcdef1234567890',
        previousDeliverySha: null,
        diffStat: '1 file changed',
        preflight: [
          { command: 'npm run typecheck', status: 'passed', exitCode: 0, output: 'TYPECHECK_OK' },
          { command: 'npm test', status: 'timed_out', exitCode: null, output: 'still running after 600s' },
          { command: 'npm run lint', status: 'unavailable', exitCode: null },
        ],
      },
    } as never);

    render(<App injectedClient={h.client} />);
    await screen.findByTestId('context-headline', {}, { timeout: 5000 });
    await user.click(screen.getByRole('button', { name: '全部动态' }));
    const row = (await screen.findAllByTestId('compact-review_request')).at(-1)!;
    expect(row).toHaveTextContent('检查 1/3 通过');
    await user.click(within(row).getByRole('button'));
    expect(within(row).getByText(/SUBMISSION_NOTE_KEPT/)).toBeInTheDocument();
    const checks = within(row).getByTestId('review-request-checks');
    expect(within(checks).getByTestId('preflight-check-item-0')).toHaveTextContent('通过');
    expect(within(checks).getByTestId('preflight-check-output-0')).toHaveTextContent('TYPECHECK_OK');
    expect(within(checks).getByTestId('preflight-check-item-1')).toHaveTextContent('超时');
    expect(within(checks).getByTestId('preflight-check-output-1')).toHaveTextContent('still running after 600s');
    expect(within(checks).getByTestId('preflight-check-item-2')).toHaveTextContent('不可用');
  }, 15_000);

  it('3: with two pending escalations, 处理决定 focuses the matching card by keyboard and acts only on it; a handled target gives feedback', async () => {
    const user = userEvent.setup();
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: false });
    const now = Date.now();
    h.store.workflow.updateAssignment(seed.taskUiId, 'asg-ui-1' as AssignmentId, { state: 'arbitrating' }, now);
    h.store.workflow.updateAssignment(seed.taskUiId, 'asg-ui-1' as AssignmentId, { state: 'needs_user' }, now);
    const second: ReviewEscalationPayload = {
      type: 'review_escalation',
      status: 'pending',
      assignmentId: 'asg-ui-1',
      authorHandle: '后端大师',
      checkerHandle: '审查官',
      round: 3,
      reviewedSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
      blockers: [{ file: 'src/server/motionState.ts', line: 134, why: '冲突错误缺少 revision', repro: '并发 patch' }],
      suggestions: [],
    };
    const secondSeq = h.store.board.appendEvent({
      taskId: seed.taskUiId,
      kind: 'gate',
      from: { kind: 'kernel' },
      body: '第二张升级卡',
      payload: second,
      createdAt: now,
    }).seq;
    const { client, emit } = wrapKernelClient(h.client);
    const decideSpy = vi.spyOn(h.orch, 'decideReviewEscalation');

    render(<App injectedClient={client} />);
    await screen.findByTestId('context-headline', {}, { timeout: 5000 });
    await user.click(screen.getByRole('tab', { name: 'Diff' }));
    await user.click(await screen.findByTestId('delivery-item-asg-ui-1', {}, { timeout: 5000 }));
    const header = await screen.findByTestId('delivery-header');
    await waitFor(() => expect(within(header).getByTestId('delivery-open-decision-btn')).toBeInTheDocument());

    within(header).getByTestId('delivery-open-decision-btn').focus();
    await user.keyboard('{Enter}');
    const target = await screen.findByTestId(`action-dock-gate-${secondSeq}`, {}, { timeout: 5000 });
    await waitFor(() => expect(document.activeElement).toBe(target));
    expect(target).toHaveAttribute('role', 'group');
    expect(target).toHaveAccessibleName(/等你决定 · @后端大师 · motionState 增加乐观并发校验 · 第 3 轮/);
    expect(target.className).toContain('focus:ring-2');
    expect(screen.getByTestId(`action-dock-gate-${seed.escalationSeq}`)).not.toBeVisible();

    // Tab moves into the focused card; its 退回继续修复 decides that gate only.
    for (let i = 0; i < 12 && (document.activeElement as HTMLElement | null)?.textContent !== '退回继续修复'; i++) await user.tab();
    expect(target).toContainElement(document.activeElement as HTMLElement);
    await user.keyboard('{Enter}');
    await waitFor(() => expect(decideSpy).toHaveBeenCalledTimes(1));
    expect(decideSpy.mock.calls[0]![0]).toMatchObject({ gateSeq: secondSeq, decision: 'reopen' });

    // A target that attention no longer lists: feedback, no expansion onto other todos, no decision sent.
    await user.click(screen.getByRole('tab', { name: 'Diff' }));
    await user.click(await screen.findByTestId('delivery-item-asg-backend-motion'));
    const btn = await screen.findByTestId('delivery-open-decision-btn');
    await user.click(screen.getByRole('tab', { name: 'Diff' }));
    const snap = await h.client.call('task/get', { taskId: seed.taskUiId });
    const remaining = snap.attention.filter((item) => item.id !== seed.escalationSeq);
    window.localStorage.clear();
    act(() => {
      fireEvent.click(btn);
      emit('attention/updated', { taskId: seed.taskUiId, items: remaining });
    });
    expect(await screen.findByText('这项决定已处理或已失效，无需再操作')).toBeInTheDocument();
    expect(decideSpy).toHaveBeenCalledTimes(1);
  }, 25_000);

  it('4: failures remain visible between assignment command records; a late response leaves a pointer back to the single card', async () => {
    const user = userEvent.setup();
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    const { client, emit } = wrapKernelClient(h.client);
    const now = Date.now();
    const p = commandPayloads('cmd_turn', seed.designerId, seed.leadId, 'asg-ui-2');

    leadSegment(h, seed.taskUiId, seed.leadId, '主控正在规划', now);
    const req = appendSystem(h, seed.taskUiId, 'raw turn request', p.request, now + 1);
    h.store.board.appendEvent({
      taskId: seed.taskUiId,
      kind: 'handoff',
      from: { kind: 'kernel' },
      body: 'preflight body',
      createdAt: now + 2,
      payload: {
        type: 'delivery_preflight_failed',
        assignmentId: 'asg-ui-2',
        deliverySha: 'abcdef1234567890',
        authorSeatId: seed.designerId,
        reason: 'failed',
        preflight: [{ command: 'npm test', status: 'failed', exitCode: 1 }],
      },
    });
    leadSegment(h, seed.taskUiId, seed.leadId, '主控继续工作', now + 3);
    const claim = appendSystem(h, seed.taskUiId, 'raw turn claim', p.claim(req.seq), now + 4);

    render(<App injectedClient={client} />);
    await screen.findByTestId('context-headline', {}, { timeout: 5000 });
    const run = () => screen.getAllByTestId('collab-run').find((el) => el.getAttribute('data-assignment-id') === 'asg-ui-2')!;
    // Pure grouping (after connect): the open lead turn keeps its own messages, the typed records land in asg-ui-2's run.
    const events = (await h.client.call('board/page', { taskId: seed.taskUiId, limit: 200 })) as BoardEvent[];
    const items = groupTimelineItems(
      [...events].sort((a, b) => a.seq - b.seq),
      seed.leadId,
    );
    const turn = items.find((i) => i.type === 'turn');
    expect(turn && turn.type === 'turn' && turn.parts.some((part) => part.ev.seq === req.seq)).toBe(false);
    const commandSeqs = items.flatMap((i) => (i.type === 'collab' && i.assignmentId === 'asg-ui-2' ? i.events.map((e) => e.seq) : []));
    expect(commandSeqs).toEqual(expect.arrayContaining([req.seq, claim.seq]));
    expect(screen.getByTestId('preflight-failed-row')).toBeVisible();

    await waitFor(() => expect(run()).toBeDefined(), { timeout: 5000 });
    await user.click(within(run()).getByTestId('collab-run-toggle'));
    expect(within(run()).getByTestId('command-request-summary-cmd_turn')).toHaveTextContent('代执行中');
    expect(within(run()).queryByTestId('preflight-failed-row')).not.toBeInTheDocument();

    // The turn ends and the user speaks before the result arrives: the response is late.
    for (const ev of [
      leadSegment(h, seed.taskUiId, seed.leadId, '主控本轮结束', now + 5, true),
      h.store.board.appendEvent({ taskId: seed.taskUiId, kind: 'user_message', from: { kind: 'user' }, body: '继续', createdAt: now + 6 }),
      appendSystem(h, seed.taskUiId, 'raw late response body', p.response(req.seq), now + 7),
    ])
      emitAppended(h, emit, seed.taskUiId, ev.seq);

    // The late record folds into a new asg-ui-2 run after the user message; expanding it shows only the pointer.
    const runs = () => screen.getAllByTestId('collab-run').filter((el) => el.getAttribute('data-assignment-id') === 'asg-ui-2');
    await waitFor(() => expect(runs()).toHaveLength(2), { timeout: 5000 });
    await user.click(within(runs()[1]!).getByTestId('collab-run-toggle'));
    const hint = await within(runs()[1]!).findByTestId('command-late-response-cmd_turn');
    expect(hint).toHaveTextContent('已返回结果：已完成 · 退出码 0');
    expect(within(hint).queryByTestId('command-request-output')).not.toBeInTheDocument();
    expect(screen.getAllByTestId('command-request-summary-cmd_turn')).toHaveLength(1);

    within(hint).getByRole('button').focus();
    await user.keyboard('{Enter}');
    const card = await screen.findByTestId('command-request-summary-cmd_turn');
    await waitFor(() => expect(card.className).toContain('seq-highlight'));
    await user.click(within(card).getByRole('button', { name: /命令申请/ }));
    expect(screen.getAllByTestId('command-request-output')).toHaveLength(1);
    expect(screen.getByTestId('command-request-output')).toHaveTextContent('ONLY_ONE_RAW_OUTPUT');

    await user.click(screen.getByRole('tab', { name: '看板' }));
    await user.click(await screen.findByRole('button', { name: '事件日志' }));
    expect(await screen.findByText('raw late response body')).toBeInTheDocument();
  }, 20_000);

  it('6: badges and todo availability follow the assignment projection and attention when delivery/list fails', async () => {
    const user = userEvent.setup();
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    let listCalls = 0;
    const { client, emit, calls } = wrapKernelClient(h.client, (method, params, fallback) => {
      if (method === 'delivery/list' && !(params as { summaryOnly?: boolean }).summaryOnly && ++listCalls > 1)
        return Promise.reject(new Error('delivery/list unavailable'));
      return fallback();
    });

    render(<App injectedClient={client} />);
    await screen.findByTestId('context-headline', {}, { timeout: 5000 });
    await user.click(screen.getByRole('tab', { name: 'Diff' }));
    await user.click(await screen.findByTestId('delivery-item-asg-ui-1', {}, { timeout: 5000 }));
    const header = await screen.findByTestId('delivery-header');
    expect(header).toHaveTextContent('需修改');
    expect(within(header).queryByTestId('delivery-open-decision-btn')).not.toBeInTheDocument();
    await waitFor(() => expect(calls.some((c) => c.method === 'delivery/diff')).toBe(true));

    // The kernel moves asg-ui-1 to needs_user and opens a decision; every later delivery/list call fails.
    const now = Date.now();
    h.store.workflow.updateAssignment(seed.taskUiId, 'asg-ui-1' as AssignmentId, { state: 'arbitrating' }, now);
    h.store.workflow.updateAssignment(seed.taskUiId, 'asg-ui-1' as AssignmentId, { state: 'needs_user' }, now);
    const gate: ReviewEscalationPayload = {
      type: 'review_escalation',
      status: 'pending',
      assignmentId: 'asg-ui-1',
      authorHandle: '后端大师',
      checkerHandle: '审查官',
      round: 2,
      reviewedSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
      blockers: [],
      suggestions: [],
    };
    h.store.board.appendEvent({
      taskId: seed.taskUiId,
      kind: 'gate',
      from: { kind: 'kernel' },
      body: '升级',
      payload: gate,
      createdAt: now,
    });
    const snap = await h.client.call('task/get', { taskId: seed.taskUiId });
    emit('assignment/updated', { taskId: seed.taskUiId, assignment: snap.assignments.find((a) => a.id === 'asg-ui-1')! });
    emit('attention/updated', { taskId: seed.taskUiId, items: snap.attention });

    await waitFor(() => expect(listCalls).toBeGreaterThan(1));
    await waitFor(() => expect(screen.getByTestId('delivery-header')).toHaveTextContent('等你决定'));
    expect(screen.getByTestId('delivery-item-asg-ui-1')).toHaveTextContent('等你决定');
    expect(within(screen.getByTestId('delivery-header')).getByTestId('delivery-open-decision-btn')).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: '看板' }));
    const card = await screen.findByTestId('delivery-card-asg-ui-1');
    expect(within(screen.getByTestId('board-column-changes_requested')).getByTestId('delivery-card-asg-ui-1')).toBe(card);
    expect(card).toHaveTextContent('等你决定');
  }, 20_000);

  it('R1: an expanded long raw output stays expanded when keyboard paging re-anchors the card on its original request', async () => {
    const user = userEvent.setup();
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    const { client } = wrapKernelClient(h.client);
    const now = Date.now();
    const p = commandPayloads('cmd_long', seed.designerId, seed.leadId, 'asg-ui-2');
    const longOutput = ['HEAD_LINE', ...Array.from({ length: 30 }, (_, i) => `line-${i + 1}`), 'TAIL_MARKER'].join('\n');

    const req = appendSystem(h, seed.taskUiId, 'raw long request', { ...p.request, command: 'npm run test:long' }, now);
    for (let i = 0; i < 230; i++) {
      h.store.board.appendEvent({
        taskId: seed.taskUiId,
        kind: 'agent_message',
        from: { kind: 'seat', seatId: seed.backendId },
        to: [seed.designerId],
        fromSnapshot: { handle: '后端大师', modelId: 'gpt-6.2-astra', backend: 'codex' },
        body: `filler ${i}`,
        createdAt: now + i + 1,
      } as never);
    }
    appendSystem(h, seed.taskUiId, 'raw long claim', p.claim(req.seq), now + 400);
    appendSystem(h, seed.taskUiId, 'raw long response', p.response(req.seq, { output: longOutput }), now + 500);

    render(<App injectedClient={client} />);
    await screen.findByTestId('context-headline', {}, { timeout: 5000 });
    const run = () => screen.getAllByTestId('collab-run').find((el) => el.getAttribute('data-assignment-id') === 'asg-ui-2')!;
    await waitFor(() => expect(run()).toBeDefined(), { timeout: 5000 });
    await user.click(within(run()).getByTestId('collab-run-toggle'));
    const partial = await screen.findByTestId('command-request-summary-cmd_long');
    await user.click(within(partial).getByRole('button', { name: /命令申请/ }));
    await user.click(within(partial).getByTestId('command-request-output-toggle'));
    expect(within(partial).getByTestId('command-request-output')).toHaveTextContent('TAIL_MARKER');

    within(partial).getByTestId('command-request-load-request').focus();
    await user.keyboard('{Enter}');
    await waitFor(
      () => {
        const cards = screen.getAllByTestId('command-request-summary-cmd_long');
        expect(cards).toHaveLength(1);
        expect(cards[0]).toHaveTextContent('npm run test:long');
      },
      { timeout: 5000 },
    );
    const merged = screen.getByTestId('command-request-summary-cmd_long');
    expect(merged).toHaveAttribute('data-state', 'open');
    const output = within(merged).getByTestId('command-request-output');
    expect(output).not.toHaveAttribute('data-truncated');
    expect(output).toHaveTextContent('HEAD_LINE');
    expect(output).toHaveTextContent('TAIL_MARKER');
    expect(within(merged).getByTestId('command-request-output-toggle')).toHaveAttribute('aria-expanded', 'true');
  }, 20_000);

  it('R2: a result that lands after the same lead turn ends (no new user message) is findable from the folded run and reached by keyboard', async () => {
    const user = userEvent.setup();
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    const { client, emit } = wrapKernelClient(h.client);
    const now = Date.now();
    const p = commandPayloads('cmd_same_turn', seed.designerId, seed.leadId, 'asg-ui-2');

    leadSegment(h, seed.taskUiId, seed.leadId, '主控正在规划', now);
    const req = appendSystem(h, seed.taskUiId, 'raw', p.request, now + 1);
    appendSystem(h, seed.taskUiId, 'raw', p.claim(req.seq), now + 2);

    render(<App injectedClient={client} />);
    await screen.findByTestId('context-headline', {}, { timeout: 5000 });
    const runs = () => screen.getAllByTestId('collab-run').filter((el) => el.getAttribute('data-assignment-id') === 'asg-ui-2');
    await waitFor(() => expect(runs()).toHaveLength(1), { timeout: 5000 });
    expect(within(runs()[0]!).queryByTestId('collab-run-command-result-cmd_same_turn')).not.toBeInTheDocument();

    // The same lead turn ends, then the result arrives; no user message in between.
    for (const ev of [
      leadSegment(h, seed.taskUiId, seed.leadId, '主控本轮结束', now + 3, true),
      appendSystem(h, seed.taskUiId, 'raw same-turn response', p.response(req.seq), now + 4),
    ])
      emitAppended(h, emit, seed.taskUiId, ev.seq);

    const chip = await within(runs()[0]!).findByTestId('collab-run-command-result-cmd_same_turn', {}, { timeout: 5000 });
    expect(chip).toHaveTextContent('命令结果：已完成 · 退出码 0');
    expect(chip.tagName).toBe('BUTTON');
    expect(within(runs()[0]!).getByTestId('collab-run-toggle')).not.toContainElement(chip);
    expect(runs()).toHaveLength(1);

    chip.focus();
    await user.keyboard('{Enter}');
    const card = await screen.findByTestId('command-request-summary-cmd_same_turn', {}, { timeout: 5000 });
    await waitFor(() => expect(card.className).toContain('seq-highlight'));
    await user.click(within(card).getByRole('button', { name: /命令申请/ }));
    expect(screen.getAllByTestId('command-request-output')).toHaveLength(1);
  }, 20_000);

  it('R3: a first delivery/list failure is not an empty list, can be retried, and projection-only entries open with a clear no-diff notice', async () => {
    const user = userEvent.setup();
    const h = createKernelTestHarness();
    await seedStandardWorkspace(h, { withoutPendingItems: true });
    let failList = true;
    const { client, calls } = wrapKernelClient(h.client, (method, params, fallback) => {
      if (method === 'delivery/list' && !(params as { summaryOnly?: boolean }).summaryOnly && failList)
        return Promise.reject(new Error('delivery/list unavailable'));
      return fallback();
    });

    render(<App injectedClient={client} />);
    await screen.findByTestId('context-headline', {}, { timeout: 5000 });
    await user.click(screen.getByRole('tab', { name: 'Diff' }));
    const list = await screen.findByTestId('delivery-list');
    const alert = await within(list).findByTestId('delivery-list-error', {}, { timeout: 5000 });
    expect(alert).toHaveTextContent('交付列表读取失败，不代表没有交付');
    expect(list).not.toHaveTextContent('还没有成员交付');

    // Projection entries stay reachable; their detail says no commit / diff data was received, and no diff is requested.
    const item = within(list).getByTestId('delivery-item-asg-ui-2');
    await user.click(item);
    const header = await screen.findByTestId('delivery-header');
    expect(header).toHaveTextContent('卡片展开/收起动效');
    expect(header).toHaveTextContent('审查中');
    expect(screen.getByTestId('delivery-diff-not-listed')).toHaveTextContent('暂无这项派工的提交与 Diff 数据');
    expect(calls.some((c) => c.method === 'delivery/diff')).toBe(false);

    // Board shows the same failure instead of the empty-state copy.
    await user.click(screen.getByRole('tab', { name: '看板' }));
    expect(await screen.findByTestId('delivery-list-error')).toBeInTheDocument();
    expect(screen.queryByText(/还没有成员交付/)).not.toBeInTheDocument();
    expect(await screen.findByTestId('delivery-card-asg-ui-2')).toBeInTheDocument();

    // Retry by keyboard once the RPC recovers: the alert clears and real diff data loads.
    failList = false;
    screen.getByTestId('delivery-list-retry').focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByTestId('delivery-list-error')).not.toBeInTheDocument());
    await user.click(screen.getByRole('tab', { name: 'Diff' }));
    await user.click(await screen.findByTestId('delivery-item-asg-ui-2'));
    await waitFor(() => expect(calls.some((c) => c.method === 'delivery/diff')).toBe(true));
    expect(screen.queryByTestId('delivery-diff-not-listed')).not.toBeInTheDocument();
  }, 20_000);

  it('R4: a response right after its card in the same run merges without a pointer (no duplicate next to the card)', () => {
    const taskId = 'task-adjacent' as TaskId;
    const mk = (seq: number, payload: Record<string, unknown>) =>
      ({
        taskId,
        seq: seq as BoardSeq,
        kind: 'system',
        from: { kind: 'kernel' },
        fromSnapshot: null,
        to: [],
        turnId: null,
        kernelTurnId: null,
        refs: [],
        body: 'raw',
        payload: { ...payload, anchor: { assignment: payload.assignmentId }, links: {}, severity: 'info' } as never,
        createdAt: seq,
      }) as BoardEvent;
    const p = commandPayloads('cmd_adj', 'seat-m' as SeatId, 'seat-l' as SeatId, 'asg-adj');
    const events = [mk(1, p.request), mk(2, p.claim(1)), mk(3, p.response(1))];
    const grouped = groupWithCommandResults(events, buildCommandRequestIndex(events), 'seat-l' as SeatId, () => false);
    expect(grouped.late.size).toBe(0);
    expect(grouped.items).toHaveLength(1);

    // Another assignment's visible records in between keep the pointer, placed at the result point after them.
    const b = commandPayloads('cmd_b', 'seat-n' as SeatId, 'seat-l' as SeatId, 'asg-b');
    const crossed = [
      mk(1, p.request),
      mk(2, p.claim(1)),
      mk(3, b.request),
      mk(4, { ...b.request, requestId: 'cmd_b2' }),
      mk(5, p.response(1)),
    ];
    const cross = groupWithCommandResults(crossed, buildCommandRequestIndex(crossed), 'seat-l' as SeatId, () => false);
    expect([...cross.late.keys()]).toEqual([5]);
    expect(cross.items.map((i) => (i.type === 'collab' ? `${i.assignmentId}:${i.events.map((e) => e.seq).join(',')}` : i.type))).toEqual([
      'asg-adj:1',
      'asg-b:3,4',
      'asg-adj:5',
    ]);
  });

  it('R5: accepted entries without a reliable delivery/list answer read 合入状态未知, stay out of 待合入 / 已合入, and resolve once the list answers', async () => {
    const user = userEvent.setup();
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    // Truth: asg-ui-3 has reached the target branch, while its projection only says accepted.
    let mode: 'fail' | 'merged' = 'fail';
    const { client, emit } = wrapKernelClient(h.client, (method, params, fallback) => {
      if (method !== 'delivery/list' || (params as { summaryOnly?: boolean }).summaryOnly) return fallback();
      if (mode === 'fail') return Promise.reject(new Error('delivery/list unavailable'));
      return (fallback() as Promise<Array<{ assignmentId: string; status: string }>>).then((list) =>
        list.map((d) => (d.assignmentId === 'asg-ui-3' ? { ...d, status: 'merged' } : d)),
      ) as never;
    });

    render(<App injectedClient={client} />);
    await screen.findByTestId('context-headline', {}, { timeout: 5000 });
    await user.click(screen.getByRole('tab', { name: 'Diff' }));
    const list = await screen.findByTestId('delivery-list');
    await within(list).findByTestId('delivery-list-error', {}, { timeout: 5000 });
    const unknownItem = within(list).getByTestId('delivery-item-asg-ui-3');
    expect(unknownItem).toHaveTextContent('已验收 · 合入状态未知');
    expect(within(list).getByTestId('delivery-group-merge_unknown')).toContainElement(unknownItem);
    expect(within(list).queryByTestId('delivery-group-accepted')).not.toBeInTheDocument();
    expect(within(list).queryByTestId('delivery-group-merged')).not.toBeInTheDocument();
    const mergeItem = within(list).getByTestId('delivery-item-merge');
    expect(mergeItem).not.toHaveTextContent('待合入');
    expect(mergeItem).not.toHaveTextContent('已合入');
    expect(mergeItem).toHaveTextContent('合入状态未知 1');

    // Details stay reachable and say the same thing.
    await user.click(unknownItem);
    expect(await screen.findByTestId('delivery-header')).toHaveTextContent('已验收 · 合入状态未知');

    await user.click(screen.getByRole('tab', { name: '看板' }));
    const unknownCol = await screen.findByTestId('board-column-merge_unknown');
    expect(within(unknownCol).getByTestId('delivery-card-asg-ui-3')).toHaveTextContent('合入状态未知');
    expect(within(screen.getByTestId('board-column-accepted')).queryByTestId('delivery-card-asg-ui-3')).not.toBeInTheDocument();

    // A reliable answer tells merged apart.
    mode = 'merged';
    await user.click(screen.getByTestId('delivery-list-retry'));
    await waitFor(() => expect(screen.queryByTestId('delivery-list-error')).not.toBeInTheDocument());
    expect(within(screen.getByTestId('board-column-merged')).getByTestId('delivery-card-asg-ui-3')).toBeInTheDocument();
    expect(screen.queryByTestId('board-column-merge_unknown')).not.toBeInTheDocument();

    // A later failed refresh makes the cached answer stale: merge state is unknown again, not kept as merged.
    mode = 'fail';
    const snap = await h.client.call('task/get', { taskId: seed.taskUiId });
    const view = snap.assignments.find((a) => a.id === 'asg-ui-3')!;
    emit('assignment/updated', { taskId: seed.taskUiId, assignment: { ...view, updatedAt: view.updatedAt + 1 } });
    await screen.findByTestId('delivery-list-error', {}, { timeout: 5000 });
    expect(within(await screen.findByTestId('board-column-merge_unknown')).getByTestId('delivery-card-asg-ui-3')).toBeInTheDocument();
  }, 20_000);

  it('R6: after success then failure, a remounted view restores the untrusted state while the next request is pending, and trust returns only on success', async () => {
    const user = userEvent.setup();
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    let mode: 'ok' | 'fail' | 'hold' = 'ok';
    let release: (() => void) | null = null;
    const { client, emit } = wrapKernelClient(h.client, (method, params, fallback) => {
      if (method !== 'delivery/list' || (params as { summaryOnly?: boolean }).summaryOnly) return fallback();
      if (mode === 'fail') return Promise.reject(new Error('delivery/list unavailable'));
      // This task is a non-Git fixture. Supply an authoritative unmerged result to exercise recovery from a stale observation.
      const full = () =>
        (fallback() as Promise<import('@swarmide/shared').DeliverySummary[]>).then((rows) =>
          rows.map((row) => (row.assignmentId === 'asg-ui-3' ? { ...row, status: 'accepted' as const } : row)),
        );
      if (mode === 'hold')
        return new Promise<void>((resolve) => {
          release = resolve;
        }).then(full);
      return full();
    });
    const diffList = async () => {
      await user.click(screen.getByRole('tab', { name: 'Diff' }));
      return screen.findByTestId('delivery-list');
    };

    render(<App injectedClient={client} />);
    await screen.findByTestId('context-headline', {}, { timeout: 5000 });
    let list = await diffList();
    // Trusted: asg-ui-3 (accepted) counts as 待合入.
    expect(await within(list).findByTestId('delivery-group-accepted', {}, { timeout: 5000 })).toContainElement(
      within(list).getByTestId('delivery-item-asg-ui-3'),
    );
    expect(within(list).getByTestId('delivery-item-merge')).toHaveTextContent('待合入 1');

    // A later refresh fails: the list is stale.
    mode = 'fail';
    const snap = await h.client.call('task/get', { taskId: seed.taskUiId });
    const view = snap.assignments.find((a) => a.id === 'asg-ui-3')!;
    emit('assignment/updated', { taskId: seed.taskUiId, assignment: { ...view, updatedAt: view.updatedAt + 1 } });
    await within(list).findByTestId('delivery-list-error', {}, { timeout: 5000 });

    // Leave the page; the remounted view's next request hangs. The stale cache must not come back as trusted.
    mode = 'hold';
    await user.click(screen.getByRole('tab', { name: '对话' }));
    await waitFor(() => expect(screen.queryByTestId('delivery-list')).not.toBeInTheDocument());
    list = await diffList();
    await waitFor(() => expect(release).not.toBeNull());
    expect(within(list).getByTestId('delivery-list-error')).toBeInTheDocument();
    expect(within(list).queryByTestId('delivery-group-accepted')).not.toBeInTheDocument();
    expect(within(list).getByTestId('delivery-item-asg-ui-3')).toHaveTextContent('已验收 · 合入状态未知');
    expect(within(list).getByTestId('delivery-item-merge')).not.toHaveTextContent('待合入');
    expect(screen.queryByText(/审查通过 · 待合入/)).not.toBeInTheDocument();

    // The pending request succeeds: trust returns.
    act(() => release!());
    await waitFor(() => expect(within(list).queryByTestId('delivery-list-error')).not.toBeInTheDocument());
    expect(within(list).getByTestId('delivery-group-accepted')).toContainElement(within(list).getByTestId('delivery-item-asg-ui-3'));
    expect(within(list).getByTestId('delivery-item-merge')).toHaveTextContent('待合入 1');
  }, 20_000);
});
