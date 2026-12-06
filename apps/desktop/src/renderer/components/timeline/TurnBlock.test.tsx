import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { BoardEvent, BoardSeq, SeatId, TaskId, TurnId, TurnStep } from '@swarmide/shared';
import { computeTurnTriggers, groupTimelineItems, isSilentTimelineEvent, selectShownTriggers, timelineGap, type TurnTimelineItem } from './mainline';
import { TurnBlock } from './TurnBlock';

const LEAD = 'seat_lead' as SeatId;
const DEV = 'seat_dev' as SeatId;
const TURN = 'turn-1' as TurnId;

function ev(seq: number, partial: Partial<BoardEvent> & { kind: BoardEvent['kind'] }): BoardEvent {
  return {
    taskId: 'tsk' as TaskId, seq: seq as BoardSeq, from: { kind: 'kernel' }, to: [], body: '', refs: [],
    fromSnapshot: null, payload: null, turnId: null, createdAt: seq * 1000, ...partial,
  };
}

const shell = (id: string, command: string, status = 'completed', at = 0): TurnStep => ({
  kind: 'tool', toolCallId: id, name: 'shell', toolKind: 'execute', title: command, status, input: { command },
  startedAt: at, endedAt: at + 100,
});

const leadSegment = (seq: number, steps: TurnStep[], createdAt = seq * 1000) =>
  ev(seq, { kind: 'agent_message', from: { kind: 'seat', seatId: LEAD }, turnId: TURN, payload: { steps, segment: true }, createdAt });
const leadFinal = (seq: number, steps: TurnStep[], durationMs: number, createdAt = seq * 1000) =>
  ev(seq, { kind: 'agent_message', from: { kind: 'seat', seatId: LEAD }, turnId: TURN, payload: { steps, turnEnd: { stopReason: 'end_turn', durationMs } }, createdAt });

describe('groupTimelineItems turn grouping', () => {
  it('merges segments, in-turn collaboration and notices into one lead turn; steer and gates stay visible', () => {
    const user = ev(1, { kind: 'user_message', from: { kind: 'user' }, body: '整理仓库' });
    const seg = leadSegment(3, [shell('a', 'git status', 'completed', 2100)]);
    const handoff = ev(4, { kind: 'handoff', from: { kind: 'seat', seatId: LEAD }, to: [DEV], body: '[派活 -> @dev] 清理路径', turnId: TURN });
    const notice = ev(5, { kind: 'system', body: '主控完全放行已开启' });
    const steer = ev(6, { kind: 'user_message', from: { kind: 'user' }, body: '本地也整理', payload: { deliveryMode: 'steer', steerTurnId: TURN } });
    const warning = ev(7, { kind: 'system', body: '@dev 额度受阻' });
    const final = leadFinal(9, [shell('b', 'npm test', 'completed', 8000), { kind: 'text', text: '完成' }], 7000);
    const items = groupTimelineItems([user, seg, handoff, notice, steer, warning, final], LEAD);

    expect(items.map((i) => i.type)).toEqual(['event', 'turn']);
    const turn = items[1] as TurnTimelineItem;
    expect(turn.final).toBe(final);
    expect(turn.parts.map((p) => [p.kind, p.ev.seq])).toEqual([
      ['steps', 3], ['collab', 4], ['notice', 5], ['visible', 6], ['visible', 7], ['steps', 9],
    ]);
  });

  it('keeps the auto-approval receipt that follows a finished turn with that turn', () => {
    const final = leadFinal(3, [shell('a', 'npm test'), { kind: 'text', text: '完成' }], 2000);
    const receipt = (seq: number, seatId: SeatId) => ev(seq, { kind: 'system', body: '本轮自动放行 1 条', turnId: seatId === LEAD ? TURN : null, payload: { type: 'auto_approval_summary', seatId, sandboxTotal: 1, policyTotal: 0 } });
    const items = groupTimelineItems([final, receipt(4, LEAD), receipt(5, DEV)], LEAD);
    expect(items.map((i) => i.type)).toEqual(['turn', 'collab']);
    expect((items[0] as TurnTimelineItem).parts.map((p) => [p.kind, p.ev.seq])).toEqual([['steps', 3], ['collab', 4]]);

    render(<TurnBlock parts={(items[0] as TurnTimelineItem).parts} final={final} renderEvent={(e) => <div data-testid="rendered-event">{e.body}</div>} />);
    const folds = screen.getAllByTestId('turn-process');
    expect(folds).toHaveLength(1);
    const texts = screen.getAllByTestId('turn-text');
    expect(texts.at(-1)).toHaveTextContent('完成');
    // The receipt sits inside the turn's last process group, not after the answer.
    expect(folds[0]!.compareDocumentPosition(texts.at(-1)!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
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
  it('shows what the lead writes to the user and folds the work between messages', async () => {
    const user = userEvent.setup();
    const seg = leadSegment(3, [{ kind: 'text', text: '我先检查工作区' }, shell('a', 'git status', 'failed', 1_000), shell('c', 'git log', 'completed', 60_000)]);
    const handoff = ev(4, { kind: 'handoff', from: { kind: 'seat', seatId: LEAD }, to: [DEV], body: '派活内容' });
    const final = leadFinal(9, [shell('b', 'npm test', 'completed', 61_000), { kind: 'text', text: '已上传到私有仓库。' }], 608_000);
    const [, turn] = groupTimelineItems([ev(1, { kind: 'user_message', from: { kind: 'user' } }), seg, handoff, final], LEAD) as [unknown, TurnTimelineItem];

    render(<TurnBlock parts={turn.parts} final={turn.final} renderEvent={(e) => <div data-testid="rendered-event">{e.body}</div>} />);
    expect(screen.getAllByTestId('turn-text').map((t) => t.textContent)).toEqual(['我先检查工作区', '已上传到私有仓库。']);
    const folds = screen.getAllByTestId('turn-process');
    expect(folds).toHaveLength(1);
    const toggle = within(folds[0]!).getByTestId('turn-process-toggle');
    expect(toggle).toHaveTextContent('已处理 1 分 0 秒 · 运行 3 条命令 · 协作 1 条');
    expect(within(folds[0]!).getByTestId('turn-process-failed')).toHaveTextContent('1 条未成功');
    expect(screen.queryByTestId('rendered-event')).not.toBeInTheDocument();

    await user.click(toggle);
    const items = screen.getByTestId('turn-process-items');
    expect(items).toHaveTextContent('git status');
    expect(within(items).getByTestId('rendered-event')).toHaveTextContent('派活内容');
  });

  it('keeps segment anchors out of the layout so they add no gap', () => {
    const parts = [leadSegment(2, [shell('a', 'ls')]), leadSegment(3, [shell('b', 'pwd')])].map((e) => ({ kind: 'steps' as const, ev: e }));
    const { container } = render(<TurnBlock parts={parts} final={null} renderEvent={() => null} />);
    for (const seq of [2, 3]) expect(container.querySelector(`#board-seq-${seq}`)!.className).toContain('absolute');
  });

  it('splits the process around a steer message and keeps it visible', () => {
    const seg = leadSegment(2, [shell('a', 'git log')]);
    const steer = ev(3, { kind: 'user_message', from: { kind: 'user' }, body: '本地也整理', payload: { deliveryMode: 'steer', steerTurnId: TURN } });
    const final = leadFinal(5, [shell('b', 'git gc'), { kind: 'text', text: '好了' }], 3000);
    const [turn] = groupTimelineItems([seg, steer, final], LEAD) as [TurnTimelineItem];
    render(<TurnBlock parts={turn.parts} final={turn.final} renderEvent={(e) => <div data-testid="visible-event">{e.body}</div>} />);
    expect(screen.getAllByTestId('turn-process')).toHaveLength(2);
    expect(screen.getByTestId('visible-event')).toHaveTextContent('本地也整理');
  });

  it('shows lead progress posts as messages and drops the board_post tool step that produced them', () => {
    const post = (seq: number, body: string) => ev(seq, { kind: 'agent_message', from: { kind: 'seat', seatId: LEAD }, body, turnId: TURN });
    const postTool: TurnStep = { kind: 'tool', toolCallId: 'p', name: 'swarm.board_post', toolKind: 'other', title: 'board_post', status: 'completed', input: {} };
    const seg = leadSegment(2, [shell('a', 'git status'), postTool]);
    const final = leadFinal(5, [shell('b', 'npm test'), { kind: 'text', text: '全部完成' }], 3000);
    const [turn] = groupTimelineItems([seg, post(3, '进度：路径已清理'), final], LEAD) as [TurnTimelineItem];
    expect(turn.parts.map((p) => p.kind)).toEqual(['steps', 'post', 'steps']);

    render(<TurnBlock parts={turn.parts} final={turn.final} renderEvent={() => null} />);
    expect(screen.getAllByTestId('turn-text').map((t) => t.textContent)).toEqual(['进度：路径已清理', '全部完成']);
    const toggles = screen.getAllByTestId('turn-process-toggle');
    expect(toggles.map((t) => t.textContent)).toEqual(['已处理 · 运行 1 条命令', '已处理 · 运行 1 条命令']);
  });

  it('shows the running step and the latest rows while the turn streams', () => {
    const seg = leadSegment(2, [shell('a', 'git merge feature')]);
    const live = { steps: [shell('b', 'npm run build', 'in_progress', Date.now())], startedAt: Date.now() - 100_000 };
    render(<TurnBlock parts={[{ kind: 'steps', ev: seg }]} final={null} live={live} renderEvent={() => null} />);
    const fold = screen.getByTestId('turn-process');
    expect(fold).toHaveAttribute('data-running', 'true');
    expect(within(fold).getByTestId('turn-process-toggle')).toHaveTextContent(/处理中 1 分 \d+ 秒 · 正在运行 \$ npm run build/);
    const tail = within(fold).getByTestId('turn-process-tail');
    expect(tail).toHaveTextContent('git merge feature');
    expect(tail).toHaveTextContent('npm run build');
  });

  it('streams the latest text as a message once the lead starts writing', () => {
    const live = { steps: [shell('b', 'npm run build', 'completed', Date.now()), { kind: 'text' as const, text: '构建通过' }], startedAt: Date.now() - 5_000 };
    render(<TurnBlock parts={[]} final={null} live={live} renderEvent={() => null} />);
    expect(screen.getByTestId('turn-process')).not.toHaveAttribute('data-running');
    expect(screen.getByTestId('turn-text')).toHaveTextContent('构建通过');
  });
});

describe('computeTurnTriggers', () => {
  const memberSeg = (seq: number, turnId: string, startedAt: number, extra: Record<string, unknown> = {}) =>
    ev(seq, { kind: 'agent_message', from: { kind: 'seat', seatId: DEV }, turnId: turnId as TurnId, payload: { steps: [shell(`s${seq}`, 'ls', 'completed', startedAt)], segment: true, ...extra }, createdAt: startedAt + 500 });
  const memberFinal = (seq: number, turnId: string, createdAt: number, durationMs: number) =>
    ev(seq, { kind: 'agent_message', from: { kind: 'seat', seatId: DEV }, turnId: turnId as TurnId, payload: { steps: [{ kind: 'text', text: 'ok' }], turnEnd: { stopReason: 'end_turn', durationMs } }, createdAt });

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
    const adjacent = groupTimelineItems([note, devTurn], DEV, { foldOutsideTurns: false });
    expect(selectShownTriggers(adjacent, triggers).size).toBe(0);
    const apart = groupTimelineItems([note, other, devTurn], DEV, { foldOutsideTurns: false });
    expect(selectShownTriggers(apart, triggers).get(4)).toBe(note);
  });

  it('still shows the trigger when the item right above it renders nothing', () => {
    const decision = ev(2, { kind: 'system', from: { kind: 'kernel' }, to: [DEV], body: '主控裁决：退回', payload: { type: 'review_escalation_decision', gateSeq: 1 } });
    const devTurn = memberSeg(4, 't9', 10_000, { triggerSeqs: [2] });
    const ctx = { decidedProposalSeqs: new Set<number>(), escalationGateSeqs: new Set([1]) };
    expect(isSilentTimelineEvent(decision, ctx)).toBe(true);
    const items = groupTimelineItems([decision, devTurn], DEV, { foldOutsideTurns: false });
    expect(selectShownTriggers(items, computeTurnTriggers([decision, devTurn]), (e) => isSilentTimelineEvent(e, ctx)).get(4)).toBe(decision);
  });
});

describe('per-seat turn grouping (focus view)', () => {
  it('merges segments of one member turn across an in-between notice and keeps other events flat', () => {
    const seg = (seq: number) => ev(seq, { kind: 'agent_message', from: { kind: 'seat', seatId: DEV }, turnId: TURN, payload: { steps: [shell(`s${seq}`, 'ls')], segment: true } });
    const notice = ev(3, { kind: 'system', body: '已为 @dev 准备验证提交' });
    const request = ev(4, { kind: 'review_request', from: { kind: 'seat', seatId: DEV }, to: [LEAD], body: '提审' });
    const final = ev(5, { kind: 'agent_message', from: { kind: 'seat', seatId: DEV }, turnId: TURN, payload: { steps: [{ kind: 'text', text: '已提审' }], turnEnd: { stopReason: 'end_turn', durationMs: 900 } } });
    const after = ev(6, { kind: 'review_verdict', from: { kind: 'seat', seatId: LEAD }, to: [DEV], body: '通过' });
    const items = groupTimelineItems([seg(2), notice, request, final, after], DEV, { foldOutsideTurns: false });
    expect(items.map((i) => i.type)).toEqual(['turn', 'event']);
    expect((items[0] as TurnTimelineItem).parts.map((p) => [p.kind, p.ev.seq])).toEqual([['steps', 2], ['notice', 3], ['collab', 4], ['steps', 5]]);
  });
});

describe('timelineGap', () => {
  it('pulls team progress onto the turn it woke and separates back-to-back turns', () => {
    const user = ev(1, { kind: 'user_message', from: { kind: 'user' }, body: '开始' });
    const turnA = leadFinal(2, [{ kind: 'text', text: '派好了' }], 1000);
    const memberPost = ev(3, { kind: 'review_request', from: { kind: 'seat', seatId: DEV }, to: [LEAD], body: '提审' });
    const turnB = ev(4, { kind: 'agent_message', from: { kind: 'seat', seatId: LEAD }, turnId: 'turn-2' as TurnId, payload: { steps: [{ kind: 'text', text: '审完了' }], turnEnd: { stopReason: 'end_turn', durationMs: 900 } } });
    const turnC = ev(5, { kind: 'agent_message', from: { kind: 'seat', seatId: LEAD }, turnId: 'turn-3' as TurnId, payload: { steps: [{ kind: 'text', text: '继续' }], turnEnd: { stopReason: 'end_turn', durationMs: 900 } } });
    const items = groupTimelineItems([user, turnA, memberPost, turnB, turnC], LEAD);
    expect(items.map((i) => i.type)).toEqual(['event', 'turn', 'collab', 'turn', 'turn']);
    expect(items.map((item, i) => timelineGap(items[i - 1] ?? null, item))).toEqual(['none', 'normal', 'normal', 'tight', 'loose']);
  });
});
