import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { BoardRecord, ExperienceId, KernelTurnId, SeatId, TaskId, TurnId, TurnStep, TurnSummary } from '@swarmide/shared';
import {
  computeTurnTriggers,
  groupTimelineItems,
  isSilentTimelineEvent,
  selectShownTriggers,
  timelineGap,
  type TurnTimelineItem,
} from './mainline';
import { TurnBlock } from './TurnBlock';
import { makeBoardEvent, makeToolStep, makeTurnFeedFixtures, type ToolStep } from '../../test/componentTestHelpers';

const LEAD = 'seat_lead' as SeatId;
const DEV = 'seat_dev' as SeatId;
const TURN = 'turn-1' as TurnId;
const kt = (id: string) => id as KernelTurnId;

let feed = makeTurnFeedFixtures();
beforeEach(() => {
  feed = makeTurnFeedFixtures();
});
const loadSteps = vi.fn(async (params: Parameters<typeof feed.steps>[0]) => feed.steps(params));
beforeEach(() => {
  loadSteps.mockClear();
});

const ev = (seq: number, partial: Partial<BoardRecord> & { kind: BoardRecord['kind'] }) =>
  feed.event(makeBoardEvent({ seq, kernelTurnId: partial.turnId ? `kt_${partial.turnId}` : null, ...partial }));
const handoffInTurn = {
  type: 'handoff',
  seatId: DEV,
  anchor: { turn: kt(`kt_${TURN}`) },
  links: {},
  severity: 'info',
};
const shell = (id: string, command: string, status: ToolStep['status'] = 'completed', at = 0): ToolStep =>
  makeToolStep({ toolCallId: id, title: command, status, input: { command }, startedAt: at, endedAt: at + 100 });
const leadSegment = (seq: number, steps: TurnStep[], createdAt = seq * 1000) =>
  ev(seq, { kind: 'agent_message', from: { kind: 'seat', seatId: LEAD }, turnId: TURN, payload: { steps, segment: true }, createdAt });
const leadFinal = (seq: number, steps: TurnStep[], durationMs: number, createdAt = seq * 1000) =>
  ev(seq, {
    kind: 'agent_message',
    from: { kind: 'seat', seatId: LEAD },
    turnId: TURN,
    payload: { steps, turnEnd: { stopReason: 'end_turn', durationMs } },
    createdAt,
  });

describe('groupTimelineItems turn grouping', () => {
  it('groups by kernel turn even when the native id is reused or missing', () => {
    const first = { ...leadSegment(1, []), kernelTurnId: kt('kt_first') };
    const second = { ...leadSegment(2, []), kernelTurnId: kt('kt_second') };
    const steer = ev(3, {
      kind: 'user_message',
      from: { kind: 'user' },
      kernelTurnId: 'kt_second',
      payload: { deliveryMode: 'steer' },
    });
    const final = { ...leadFinal(4, [], 20), kernelTurnId: kt('kt_second'), turnId: null };
    const items = groupTimelineItems([first, second, steer, final], LEAD);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ kernelTurnId: 'kt_first', parts: [{ ev: first }] });
    expect(items[1]).toMatchObject({ kernelTurnId: 'kt_second', parts: [{ ev: second }, { ev: steer }, { ev: final }], final });
  });

  it('merges turn-anchored events and keeps task and gate rows separate', () => {
    const user = ev(1, { kind: 'user_message', from: { kind: 'user' }, body: '整理仓库' });
    const seg = leadSegment(3, [shell('a', 'git status', 'completed', 2100)]);
    const handoff = ev(4, {
      kind: 'handoff',
      from: { kind: 'seat', seatId: LEAD },
      to: [DEV],
      body: '[派活 -> @dev] 清理路径',
      turnId: TURN,
      payload: handoffInTurn,
    });
    const notice = ev(5, { kind: 'system', body: '主控完全放行已开启' });
    const steer = ev(6, {
      kind: 'user_message',
      from: { kind: 'user' },
      turnId: TURN,
      body: '本地也整理',
      payload: { deliveryMode: 'steer' },
    });
    const warning = ev(7, { kind: 'system', body: '@dev 额度受阻', payload: { type: 'quota_retry_failed' } });
    const final = leadFinal(9, [shell('b', 'npm test', 'completed', 8000), { kind: 'text', text: '完成' }], 7000);
    const items = groupTimelineItems([user, seg, handoff, notice, steer, warning, final], LEAD);

    expect(items.map((i) => i.type)).toEqual(['event', 'turn', 'event', 'event']);
    expect(items.slice(2)).toEqual([
      { type: 'event', ev: notice },
      { type: 'event', ev: warning },
    ]);
    const turn = items[1] as TurnTimelineItem;
    expect(turn.final).toBe(final);
    expect(turn.parts.map((p) => [p.kind, p.ev.seq])).toEqual([
      ['steps', 3],
      ['collab', 4],
      ['visible', 6],
      ['steps', 9],
    ]);
  });

  it('keeps the auto-approval receipt that follows a finished turn with that turn, below its text', () => {
    const final = leadFinal(3, [shell('a', 'npm test'), { kind: 'text', text: '完成' }], 2000);
    const receipt = (seq: number, seatId: SeatId) =>
      ev(seq, {
        kind: 'system',
        body: '本轮自动放行 1 条',
        turnId: seatId === LEAD ? TURN : null,
        payload: {
          type: 'auto_approval_summary',
          seatId,
          sandboxTotal: 1,
          policyTotal: 0,
          anchor: seatId === LEAD ? { turn: kt(`kt_${TURN}`) } : { task: true },
          links: {},
          severity: 'info',
        },
      });
    const items = groupTimelineItems([final, receipt(4, LEAD), receipt(5, DEV)], LEAD);
    expect(items.map((i) => i.type)).toEqual(['turn', 'collab']);
    expect((items[0] as TurnTimelineItem).parts.map((p) => [p.kind, p.ev.seq])).toEqual([
      ['steps', 3],
      ['collab', 4],
    ]);

    render(
      <TurnBlock
        loadSteps={loadSteps}
        parts={(items[0] as TurnTimelineItem).parts}
        final={final}
        renderEvent={(e) => <div data-testid="rendered-event">{e.body}</div>}
      />,
    );
    const folds = screen.getAllByTestId('turn-process');
    expect(folds).toHaveLength(1);
    const texts = screen.getAllByTestId('turn-text');
    expect(texts.at(-1)).toHaveTextContent('完成');
    expect(texts.at(-1)!.compareDocumentPosition(folds[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('closes an unfinished turn when the user sends a new (non-steer) message', () => {
    const seg = leadSegment(2, [shell('a', 'ls')]);
    const next = ev(3, { kind: 'user_message', from: { kind: 'user' }, body: '换个问题' });
    const items = groupTimelineItems([seg, next], LEAD);
    expect(items.map((i) => i.type)).toEqual(['turn', 'event']);
    expect((items[0] as TurnTimelineItem).final).toBeNull();
  });
});

describe('TurnBlock', () => {
  it("shows what the lead writes to the user and folds all of the turn's work into one row below it", async () => {
    const user = userEvent.setup();
    const seg = leadSegment(3, [
      { kind: 'text', text: '我先检查工作区' },
      shell('a', 'git status', 'failed', 1_000),
      shell('c', 'git log', 'completed', 60_000),
    ]);
    const handoff = ev(4, {
      kind: 'handoff',
      from: { kind: 'seat', seatId: LEAD },
      to: [DEV],
      body: '派活内容',
      turnId: TURN,
      payload: handoffInTurn,
    });
    const final = leadFinal(9, [shell('b', 'npm test', 'completed', 61_000), { kind: 'text', text: '已上传到私有仓库。' }], 608_000);
    const [, turn] = groupTimelineItems([ev(1, { kind: 'user_message', from: { kind: 'user' } }), seg, handoff, final], LEAD) as [
      unknown,
      TurnTimelineItem,
    ];

    render(
      <TurnBlock
        loadSteps={loadSteps}
        parts={turn.parts}
        final={turn.final}
        renderEvent={(e) => <div data-testid="rendered-event">{e.body}</div>}
      />,
    );
    expect(screen.getAllByTestId('turn-text').map((t) => t.textContent)).toEqual(['我先检查工作区', '已上传到私有仓库。']);
    const folds = screen.getAllByTestId('turn-process');
    expect(folds).toHaveLength(1);
    const toggle = within(folds[0]!).getByTestId('turn-process-toggle');
    expect(toggle).toHaveTextContent('10 分 8 秒 · 运行 3 条命令 · 协作 1 条');
    expect(screen.getAllByTestId('turn-text').at(-1)!.compareDocumentPosition(folds[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(folds[0]!).getByTestId('turn-process-failed')).toHaveTextContent('1 条未成功');
    expect(screen.queryByTestId('rendered-event')).not.toBeInTheDocument();

    await user.click(toggle);
    expect(loadSteps).toHaveBeenCalledOnce();
    const items = await screen.findByTestId('turn-process-items');
    expect(items).toHaveTextContent('git status');
    expect(within(items).getByTestId('rendered-event')).toHaveTextContent('派活内容');
  });

  it('keeps segment anchors out of the layout so they add no gap', () => {
    const parts = [leadSegment(2, [shell('a', 'ls')]), leadSegment(3, [shell('b', 'pwd')])].map((e) => ({ kind: 'steps' as const, ev: e }));
    const { container } = render(<TurnBlock loadSteps={loadSteps} parts={parts} final={null} renderEvent={() => null} />);
    for (const seq of [2, 3]) expect(container.querySelector(`#board-seq-${seq}`)!.className).toContain('absolute');
  });

  it('keeps a steer message visible and still gives the turn a single process row', () => {
    const seg = leadSegment(2, [shell('a', 'git log')]);
    const steer = ev(3, {
      kind: 'user_message',
      from: { kind: 'user' },
      turnId: TURN,
      body: '本地也整理',
      payload: { deliveryMode: 'steer' },
    });
    const final = leadFinal(5, [shell('b', 'git gc'), { kind: 'text', text: '好了' }], 3000);
    const [turn] = groupTimelineItems([seg, steer, final], LEAD) as [TurnTimelineItem];
    render(
      <TurnBlock
        loadSteps={loadSteps}
        parts={turn.parts}
        final={turn.final}
        renderEvent={(e) => <div data-testid="visible-event">{e.body}</div>}
      />,
    );
    expect(screen.getAllByTestId('turn-process')).toHaveLength(1);
    expect(screen.getByTestId('turn-process-toggle')).toHaveTextContent('运行 2 条命令');
    expect(screen.getByTestId('visible-event')).toHaveTextContent('本地也整理');
  });

  it('shows lead progress posts as messages and drops the board_post tool step that produced them', () => {
    const post = (seq: number, body: string) =>
      ev(seq, { kind: 'agent_message', from: { kind: 'seat', seatId: LEAD }, body, turnId: TURN });
    const postTool: TurnStep = makeToolStep({
      toolCallId: 'p',
      name: 'swarm.board_post',
      toolKind: 'other',
      title: 'board_post',
      input: {},
    });
    const seg = leadSegment(2, [shell('a', 'git status'), postTool]);
    const final = leadFinal(5, [shell('b', 'npm test'), { kind: 'text', text: '全部完成' }], 3000);
    const [turn] = groupTimelineItems([seg, post(3, '进度：路径已清理'), final], LEAD) as [TurnTimelineItem];
    expect(turn.parts.map((p) => p.kind)).toEqual(['steps', 'post', 'steps']);

    render(<TurnBlock loadSteps={loadSteps} parts={turn.parts} final={turn.final} renderEvent={() => null} />);
    expect(screen.getAllByTestId('turn-text').map((t) => t.textContent)).toEqual(['进度：路径已清理', '全部完成']);
    expect(screen.getAllByTestId('turn-process-toggle').map((t) => t.textContent)).toEqual(['3 秒 · 运行 2 条命令']);
  });

  it('shows the live step immediately and loads settled history on expansion', async () => {
    const seg = leadSegment(2, [shell('a', 'git merge feature')]);
    const live = { steps: [shell('b', 'npm run build', 'in_progress', Date.now())], startedAt: Date.now() - 100_000 };
    render(<TurnBlock loadSteps={loadSteps} parts={[{ kind: 'steps', ev: seg }]} final={null} live={live} renderEvent={() => null} />);
    const fold = screen.getByTestId('turn-process');
    expect(fold).toHaveAttribute('data-running', 'true');
    expect(within(fold).getByTestId('turn-process-toggle')).toHaveTextContent(/处理中 1 分 \d+ 秒 · 正在运行 \$ npm run build/);
    const tail = within(fold).getByTestId('turn-process-tail');
    expect(tail).not.toHaveTextContent('git merge feature');
    expect(tail).toHaveTextContent('npm run build');
    expect(loadSteps).not.toHaveBeenCalled();
    await userEvent.click(within(fold).getByTestId('turn-process-toggle'));
    expect(await within(fold).findByText(/git merge feature/)).toBeInTheDocument();
  });

  it('does not drop expanded history back to the live tail when another step streams in', async () => {
    const seg = leadSegment(2, [shell('a', 'git merge feature')]);
    const startedAt = Date.now() - 100_000;
    const live = { steps: [shell('b', 'npm run build', 'in_progress', Date.now())], startedAt };
    const parts = [{ kind: 'steps' as const, ev: seg }];
    const { rerender } = render(<TurnBlock loadSteps={loadSteps} parts={parts} final={null} live={live} renderEvent={() => null} />);
    await userEvent.click(screen.getByTestId('turn-process-toggle'));
    expect(await screen.findByText(/git merge feature/)).toBeInTheDocument();
    expect(loadSteps).toHaveBeenCalledOnce();

    rerender(
      <TurnBlock
        loadSteps={loadSteps}
        parts={parts}
        final={null}
        renderEvent={() => null}
        live={{ steps: [...live.steps, shell('c', 'npm test', 'in_progress', Date.now())], startedAt }}
      />,
    );

    const items = screen.getByTestId('turn-process-items');
    expect(items).toHaveTextContent('git merge feature');
    expect(items).toHaveTextContent('npm run build');
    expect(items).toHaveTextContent('npm test');
    expect(screen.queryByTestId('turn-process-tail')).not.toBeInTheDocument();
    expect(loadSteps).toHaveBeenCalledOnce();
  });

  it("streams the latest text as a message while the turn's process row keeps running", () => {
    const live = {
      steps: [shell('b', 'npm run build', 'completed', Date.now()), { kind: 'text' as const, text: '构建通过' }],
      startedAt: Date.now() - 5_000,
    };
    render(<TurnBlock loadSteps={loadSteps} parts={[]} final={null} live={live} renderEvent={() => null} />);
    expect(screen.getByTestId('turn-process')).toHaveAttribute('data-running', 'true');
    expect(screen.getByTestId('turn-text')).toHaveTextContent('构建通过');
    expect(
      screen.getByTestId('turn-text').compareDocumentPosition(screen.getByTestId('turn-process')) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('hides streaming [SILENT] marker prefixes for lead turns while still rendering member literal [SILENT] and normal bracketed replies', () => {
    const { rerender } = render(
      <TurnBlock
        loadSteps={loadSteps}
        parts={[]}
        final={null}
        live={{ steps: [{ kind: 'text', text: '[' }], hideSilentMarker: true }}
        renderEvent={() => null}
      />,
    );
    expect(screen.queryByTestId('turn-text')).not.toBeInTheDocument();

    rerender(
      <TurnBlock
        loadSteps={loadSteps}
        parts={[]}
        final={null}
        live={{ steps: [{ kind: 'text', text: '  [SILENT' }], hideSilentMarker: true }}
        renderEvent={() => null}
      />,
    );
    expect(screen.queryByTestId('turn-text')).not.toBeInTheDocument();

    rerender(
      <TurnBlock
        loadSteps={loadSteps}
        parts={[]}
        final={null}
        live={{ steps: [{ kind: 'text', text: '[SILENT]' }], hideSilentMarker: true }}
        renderEvent={() => null}
      />,
    );
    expect(screen.queryByTestId('turn-text')).not.toBeInTheDocument();

    rerender(
      <TurnBlock
        loadSteps={loadSteps}
        parts={[]}
        final={null}
        live={{ steps: [{ kind: 'text', text: '[SILENT]\n\n任务已完成' }], hideSilentMarker: true }}
        renderEvent={() => null}
      />,
    );
    expect(screen.getByTestId('turn-text')).toHaveTextContent('任务已完成');
    expect(screen.getByTestId('turn-text')).not.toHaveTextContent('[SILENT]');

    rerender(
      <TurnBlock
        loadSteps={loadSteps}
        parts={[]}
        final={null}
        live={{ steps: [{ kind: 'text', text: '[SILENT] 补充说明' }], hideSilentMarker: true }}
        renderEvent={() => null}
      />,
    );
    expect(screen.getByTestId('turn-text')).toHaveTextContent('[SILENT] 补充说明');

    // Member stream (hideSilentMarker omitted/false) renders literal [SILENT] without suppression
    rerender(
      <TurnBlock
        loadSteps={loadSteps}
        parts={[]}
        final={null}
        live={{ steps: [{ kind: 'text', text: '[SILENT]' }], hideSilentMarker: false }}
        renderEvent={() => null}
      />,
    );
    expect(screen.getByTestId('turn-text')).toHaveTextContent('[SILENT]');
  });

  it('renders a finished silent lead turn without prose while preserving its process row and checkpoint actions', () => {
    const final = leadFinal(6, [shell('a', 'git status', 'completed', 1000)], 2000);
    render(
      <TurnBlock
        loadSteps={loadSteps}
        parts={[{ kind: 'steps', ev: final }]}
        final={final}
        end={{
          projectDir: null,
          actions: (
            <>
              <button type="button">回退</button>
              <button type="button">分叉</button>
            </>
          ),
        }}
        renderEvent={() => null}
      />,
    );
    expect(screen.queryByTestId('turn-text')).not.toBeInTheDocument();
    expect(screen.getByTestId('turn-process-toggle')).toHaveTextContent('2 秒 · 运行 1 条命令');
    expect(screen.getByRole('button', { name: '回退' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '分叉' })).toBeInTheDocument();
  });
});

describe('turn process row from the turn summary', () => {
  const summary = (over: Partial<TurnSummary> = {}): TurnSummary => ({
    taskId: 'task' as TaskId,
    kernelTurnId: 'kt_1' as TurnSummary['kernelTurnId'],
    nativeTurnId: null,
    seatId: LEAD,
    startedAt: 0,
    endedAt: 148_000,
    durationMs: 148_000,
    stopReason: 'end_turn',
    thoughtMs: 24_000,
    tools: { execute: 2 },
    failedTools: 0,
    recalledExperienceIds: ['exp_1', 'exp_2', 'exp_3'] as ExperienceId[],
    recordedExperienceIds: [],
    autoApprovals: 0,
    triggerSeqs: [],
    answerSeq: null,
    updatedAt: 148_000,
    files: {
      status: 'observed',
      items: [
        { path: 'src/a.ts', additions: 40, deletions: 8 },
        { path: 'b.ts', additions: 2, deletions: 0 },
      ],
    },
    ...over,
  });

  it('reads duration, thinking, recall and changed files from the summary and lists files on expand', async () => {
    const final = { ...leadFinal(3, [shell('a', 'npm test'), { kind: 'text', text: '完成' }], 148_000), kernelTurnId: kt('kt_1') };
    render(
      <TurnBlock loadSteps={loadSteps} parts={[{ kind: 'steps', ev: final }]} final={final} summary={summary()} renderEvent={() => null} />,
    );
    const toggle = screen.getByTestId('turn-process-toggle');
    expect(toggle).toHaveTextContent('2 分 28 秒 · 思考 24 秒 · 运行 1 条命令 · 召回 3 条经验');
    expect(within(toggle).getByTestId('turn-files-stat')).toHaveTextContent('改 2 文件+42−8');
    await userEvent.click(toggle);
    expect(await screen.findByTestId('turn-change-summary-files')).toHaveTextContent('src/a.ts');
  });

  it('omits unavailable file change placeholders rather than showing unknown text, and names a turn that did not end normally', () => {
    const final = {
      ...ev(3, {
        kind: 'agent_message',
        from: { kind: 'seat', seatId: LEAD },
        turnId: TURN,
        payload: { steps: [{ kind: 'text', text: '停了' }], turnEnd: { stopReason: 'interrupted', durationMs: 5000 } },
      }),
      kernelTurnId: kt('kt_1'),
    };
    render(
      <TurnBlock
        loadSteps={loadSteps}
        parts={[{ kind: 'steps', ev: final }]}
        final={final}
        summary={summary({
          files: { status: 'unavailable', reason: 'user_workdir' },
          thoughtMs: 0,
          recalledExperienceIds: [],
          durationMs: 5000,
        })}
        renderEvent={() => null}
      />,
    );
    const toggle = screen.getByTestId('turn-process-toggle');
    expect(toggle).toHaveTextContent(/^已中断 · 5 秒$/);
    expect(within(toggle).queryByTestId('turn-files-stat')).not.toBeInTheDocument();
    expect(toggle).not.toHaveTextContent('改动未知');
    expect(toggle).not.toHaveAttribute('aria-expanded');
  });

  it('keeps the bottom-right footer actions always visible at muted contrast without hover opacity-0', () => {
    const final = { ...leadFinal(4, [{ kind: 'text', text: '完成答复' }], 2000), kernelTurnId: kt('kt_2') };
    render(
      <TurnBlock
        loadSteps={loadSteps}
        parts={[{ kind: 'steps', ev: final }]}
        final={final}
        summary={summary({ files: { status: 'observed', items: [] }, thoughtMs: 0, recalledExperienceIds: [], durationMs: 2000 })}
        end={{
          projectDir: null,
          actions: (
            <>
              <button type="button">回退</button>
              <button type="button">分叉</button>
            </>
          ),
        }}
        renderEvent={() => null}
      />,
    );
    const actions = screen.getByTestId('turn-end-actions');
    expect(actions.className).not.toContain('opacity-0');
    expect(actions.className).toContain('text-faint-foreground');
    expect(within(actions).getByTestId('turn-end-copy').className).toContain('hover:text-foreground');
    expect(within(actions).getByRole('button', { name: '回退' })).toBeInTheDocument();
    expect(within(actions).getByRole('button', { name: '分叉' })).toBeInTheDocument();
    expect(screen.queryByTestId('turn-files-stat')).not.toBeInTheDocument();
  });
});

describe('computeTurnTriggers', () => {
  const memberSeg = (seq: number, turnId: string, startedAt: number, extra: Record<string, unknown> = {}) =>
    ev(seq, {
      kind: 'agent_message',
      from: { kind: 'seat', seatId: DEV },
      turnId: turnId as TurnId,
      payload: { steps: [shell(`s${seq}`, 'ls', 'completed', startedAt)], segment: true, ...extra },
      createdAt: startedAt + 500,
    });

  it('prefers the trigger recorded by the kernel and skips turns the user started', () => {
    const user = ev(1, { kind: 'user_message', from: { kind: 'user' }, to: [LEAD], body: '开始' });
    const note = ev(2, { kind: 'system', from: { kind: 'kernel' }, to: [DEV], body: '准备验证提交' });
    const leadTurn = leadFinal(3, [{ kind: 'text', text: '好' }], 500);
    const devTurn = memberSeg(4, 't9', 10_000, { triggerSeqs: [2] });
    const triggers = computeTurnTriggers([user, note, leadTurn, devTurn]);
    expect(triggers.has(3)).toBe(false);
    expect(triggers.get(4)).toBe(note);
  });

  it('does not repeat the trigger when it is the item right above the turn', () => {
    const note = ev(2, { kind: 'system', from: { kind: 'kernel' }, to: [DEV], body: '主控裁决：退回' });
    const other = ev(3, { kind: 'system', from: { kind: 'kernel' }, body: '无关提示' });
    const devTurn = memberSeg(4, 't9', 10_000, { triggerSeqs: [2] });
    const triggers = computeTurnTriggers([note, devTurn]);
    expect(selectShownTriggers(groupTimelineItems([note, devTurn], DEV, { foldOutsideTurns: false }), triggers).size).toBe(0);
    expect(selectShownTriggers(groupTimelineItems([note, other, devTurn], DEV, { foldOutsideTurns: false }), triggers).get(4)).toBe(note);
  });

  it('still shows the trigger when the item right above it renders nothing', () => {
    const decision = ev(2, {
      kind: 'system',
      from: { kind: 'kernel' },
      to: [DEV],
      body: '主控裁决：退回',
      payload: { type: 'review_escalation_decision', gateSeq: 1 },
    });
    const devTurn = memberSeg(4, 't9', 10_000, { triggerSeqs: [2] });
    const ctx = { decidedProposalSeqs: new Set<number>(), escalationGateSeqs: new Set([1]) };
    expect(isSilentTimelineEvent(decision, ctx)).toBe(true);
    const items = groupTimelineItems([decision, devTurn], DEV, { foldOutsideTurns: false });
    expect(selectShownTriggers(items, computeTurnTriggers([decision, devTurn]), (e) => isSilentTimelineEvent(e, ctx)).get(4)).toBe(
      decision,
    );
  });
});

describe('per-seat turn grouping (focus view)', () => {
  it('merges segments of one member turn across an in-between notice and keeps other events flat', () => {
    const seg = (seq: number) =>
      ev(seq, {
        kind: 'agent_message',
        from: { kind: 'seat', seatId: DEV },
        turnId: TURN,
        payload: { steps: [shell(`s${seq}`, 'ls')], segment: true },
      });
    const notice = ev(3, { kind: 'system', body: '已为 @dev 准备验证提交' });
    const request = ev(4, { kind: 'review_request', from: { kind: 'seat', seatId: DEV }, to: [LEAD], body: '提审' });
    const final = ev(5, {
      kind: 'agent_message',
      from: { kind: 'seat', seatId: DEV },
      turnId: TURN,
      payload: { steps: [{ kind: 'text', text: '已提审' }], turnEnd: { stopReason: 'end_turn', durationMs: 900 } },
    });
    const after = ev(6, { kind: 'review_verdict', from: { kind: 'seat', seatId: LEAD }, to: [DEV], body: '通过' });
    const items = groupTimelineItems([seg(2), notice, request, final, after], DEV, { foldOutsideTurns: false });
    expect(items.map((i) => i.type)).toEqual(['turn', 'event', 'event', 'event']);
    expect((items[0] as TurnTimelineItem).parts.map((p) => [p.kind, p.ev.seq])).toEqual([
      ['steps', 2],
      ['steps', 5],
    ]);
    expect(items.slice(1)).toEqual([
      { type: 'event', ev: notice },
      { type: 'event', ev: request },
      { type: 'event', ev: after },
    ]);
  });
});

describe('timelineGap', () => {
  it('spaces team rows like any other item and separates back-to-back turns', () => {
    const user = ev(1, { kind: 'user_message', from: { kind: 'user' }, body: '开始' });
    const turnA = leadFinal(2, [{ kind: 'text', text: '派好了' }], 1000);
    const memberPost = ev(3, { kind: 'review_request', from: { kind: 'seat', seatId: DEV }, to: [LEAD], body: '提审' });
    const turnB = ev(4, {
      kind: 'agent_message',
      from: { kind: 'seat', seatId: LEAD },
      turnId: 'turn-2' as TurnId,
      payload: { steps: [{ kind: 'text', text: '审完了' }], turnEnd: { stopReason: 'end_turn', durationMs: 900 } },
    });
    const turnC = ev(5, {
      kind: 'agent_message',
      from: { kind: 'seat', seatId: LEAD },
      turnId: 'turn-3' as TurnId,
      payload: { steps: [{ kind: 'text', text: '继续' }], turnEnd: { stopReason: 'end_turn', durationMs: 900 } },
    });
    const items = groupTimelineItems([user, turnA, memberPost, turnB, turnC], LEAD);
    expect(items.map((i) => i.type)).toEqual(['event', 'turn', 'collab', 'turn', 'turn']);
    expect(items.map((item, i) => timelineGap(items[i - 1] ?? null, item))).toEqual(['none', 'normal', 'normal', 'normal', 'loose']);
  });
});

describe('plan tool calls inside a turn', () => {
  const plan = (id: string, name = 'TaskUpdate', status: ToolStep['status'] = 'completed') =>
    makeToolStep({ toolCallId: id, name, title: name, status });
  const none = () => null;

  it('do not take the running tail rows from real work', () => {
    const steps: TurnStep[] = [shell('a', 'npm run build'), plan('p1'), plan('p2', 'update_steps'), plan('p3', 'TodoWrite', 'in_progress')];
    render(<TurnBlock loadSteps={loadSteps} parts={[]} final={null} live={{ steps }} renderEvent={none} />);
    const tail = screen.getByTestId('turn-process-tail');
    expect(tail).toHaveTextContent('npm run build');
    expect(tail).not.toHaveTextContent(/TaskUpdate|TodoWrite|更新计划/);
    expect(screen.getByTestId('turn-process-toggle')).not.toHaveTextContent('TodoWrite');
  });

  it('leave nothing to expand in a finished turn and keep a running placeholder when live work ends on a plan call', () => {
    const final = leadFinal(2, [{ kind: 'text', text: '先看看' }, plan('p'), { kind: 'text', text: '完成' }], 1000);
    const { unmount } = render(
      <TurnBlock loadSteps={loadSteps} parts={[{ kind: 'steps', ev: feed.event(final) }]} final={final} renderEvent={none} />,
    );
    expect(screen.getAllByTestId('turn-process')).toHaveLength(1);
    expect(screen.getByTestId('turn-process-toggle')).not.toHaveAttribute('aria-expanded');
    expect(screen.getByTestId('turn-process-toggle')).not.toHaveTextContent(/TaskUpdate|更新计划/);
    unmount();
    render(
      <TurnBlock
        loadSteps={loadSteps}
        parts={[]}
        final={null}
        live={{ steps: [{ kind: 'text', text: '先看看' }, plan('p', 'update_steps', 'in_progress')] }}
        renderEvent={none}
      />,
    );
    expect(screen.getByTestId('turn-process')).toHaveAttribute('data-running', 'true');
    expect(screen.getByTestId('turn-process-toggle')).not.toHaveAttribute('aria-expanded');
    expect(screen.getByTestId('turn-process-toggle')).toHaveTextContent('处理中');
  });

  it('places the turn header below leading steered user messages so avatar stays attached to the turn body', () => {
    const seg = leadSegment(1, [shell('a', 'git status', 'completed', 1000)]);
    const steer = ev(2, {
      kind: 'user_message',
      from: { kind: 'user' },
      turnId: TURN,
      body: '中途插话内容',
      payload: { deliveryMode: 'steer' },
    });
    const final = leadFinal(3, [{ kind: 'text', text: '主控最终回复' }], 1000);
    const items = groupTimelineItems([seg, steer, final], LEAD);
    const turn = items[0] as TurnTimelineItem;

    render(
      <TurnBlock
        header={<div data-testid="turn-header">主控</div>}
        bodyClassName="pl-[26px]"
        parts={turn.parts}
        final={turn.final}
        loadSteps={loadSteps}
        renderEvent={(e) => <div data-testid="steer-msg">{e.body}</div>}
      />,
    );

    const steerEl = screen.getByTestId('steer-msg');
    const headerEl = screen.getByTestId('turn-header');
    const textEl = screen.getByTestId('turn-text');
    expect(steerEl.compareDocumentPosition(headerEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(headerEl.compareDocumentPosition(textEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
