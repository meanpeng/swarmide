import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { BoardEvent, Seat, SeatId, TaskId } from '@swarmide/shared';
import type { LiveSeatStream } from '../../store/SwarmContext';
import { extractEditDiff, humanizeToolName, isEventBackedSwarmStep, summarizeToolError, unwrapShellCommand } from './toolMeta';
import { SystemNotice } from './SystemNotice';
import { isTeamStatusSeat, TeamStatusBarView } from './TeamStatusBar';
import { CompactCollabEvent } from './CompactCollabEvent';
import { isDirectedSeatMessage } from './mainline';
import { makeBoardEvent, makeSeat, makeToolStep } from '../../test/componentTestHelpers';

const TASK = 'tsk' as TaskId;

describe('unwrapShellCommand', () => {
  it.each([
    ["/bin/zsh -lc 'git status --short'", 'git status --short'],
    ['bash -lc "npm run verify"', 'npm run verify'],
    ["/bin/zsh -lc 'echo '\\''hi'\\'''", "echo 'hi'"],
    [`/bin/zsh -lc "git show | rg '"'^[-+] {4}"node'"'"`, `git show | rg '^[-+] {4}"node'`],
    ['/bin/zsh -lc "node -e \'import { a } from \\"x\\"\'"', `node -e 'import { a } from "x"'`],
    [`/bin/zsh -lc 'cd "/Users/x/Library/Application Support/SwarmIDE/worktrees/abc" && npm test'`, 'npm test'],
    ['cd /repo; git status', 'git status'],
    ['cd /Users/x/Application\\ Support/wt; grep -rn foo .', 'grep -rn foo .'],
    ['cd /repo', 'cd /repo'],
    ['npm test', 'npm test'],
    ["/bin/zsh -lc 'a' extra", "/bin/zsh -lc 'a' extra"],
    ["/bin/zsh -lc 'unterminated", "/bin/zsh -lc 'unterminated"],
  ])('unwraps %s', (input, expected) => {
    expect(unwrapShellCommand(input)).toBe(expected);
  });
});

describe('SystemNotice', () => {
  const notice = (body: string, type = 'seat_renamed') =>
    makeBoardEvent({ taskId: TASK, seq: 4, kind: 'system', body, payload: { type }, createdAt: 1 });

  it('shows routine state changes as a quiet line and problems as a warning', () => {
    const { rerender } = render(<SystemNotice ev={notice('成员名称已更新。')} />);
    expect(screen.getByTestId('system-notice')).not.toHaveAttribute('data-tone');
    expect(screen.getByTestId('system-notice')).toHaveTextContent('系统');
    rerender(<SystemNotice ev={notice('当前没有岗位在执行', 'stall')} />);
    expect(screen.getByTestId('system-notice')).toHaveAttribute('data-tone', 'warning');
  });
});

describe('TeamStatusBarView', () => {
  const seat = (id: string, handle: string, runtime: Seat['runtime'], role: Seat['role'] = 'member') =>
    makeSeat({ id: id as SeatId, taskId: TASK, handle, role, runtime });

  it('lists working members with what they are doing and opens the member on click', async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    const seats = [
      seat('a', '实现', 'running'),
      seat('b', '评审', 'awaiting_approval'),
      seat('c', '空闲', 'idle'),
      seat('l', '主控', 'running', 'lead'),
    ];
    const working = seats.filter(isTeamStatusSeat);
    expect(working.map((s) => s.handle)).toEqual(['实现', '评审']);
    const streams: Record<string, LiveSeatStream> = {
      a: {
        taskId: TASK,
        text: '',
        thought: '',
        lastLine: '',
        updatedAt: 1,
        activeTools: [],
        steps: [makeToolStep({ toolCallId: 't', title: 'x', status: 'in_progress', input: { command: "/bin/zsh -lc 'npm test'" } })],
      },
    };
    render(<TeamStatusBarView taskId={TASK} seats={working} streams={streams} onOpenSeat={onOpen} />);
    expect(screen.getByTestId('team-status-a')).toHaveTextContent('@实现正在运行 $ npm test');
    expect(screen.getByTestId('team-status-b')).toHaveTextContent('@评审待审批');
    await user.click(screen.getByTestId('team-status-b'));
    expect(onOpen).toHaveBeenCalledWith('b');
  });
});

describe('lead messages addressed to members', () => {
  it('render as a one-line "主控 → @member" row instead of looking like a reply to the user', async () => {
    const user = userEvent.setup();
    const lead = 'lead' as SeatId;
    const ev: BoardEvent = makeBoardEvent({
      taskId: TASK,
      seq: 9,
      kind: 'agent_message',
      from: { kind: 'seat', seatId: lead },
      to: ['eval' as SeatId],
      body: '评分阶段请先生成并固定盲样本。\n再注入隐藏探针。',
      createdAt: 1,
    });
    expect(isDirectedSeatMessage(ev)).toBe(true);
    expect(isDirectedSeatMessage({ ...ev, to: [lead] })).toBe(false);
    const handles: Record<string, string> = { lead: '主控', eval: '消融评测' };
    render(<CompactCollabEvent ev={ev} handleOf={(id) => handles[id]} isHighlighted={false} />);
    const row = screen.getByTestId('compact-agent_message');
    expect(row).toHaveTextContent('主控 → @消融评测：评分阶段请先生成并固定盲样本。');
    expect(row).not.toHaveTextContent('再注入隐藏探针');
    await user.click(screen.getByRole('button'));
    expect(row).toHaveTextContent('再注入隐藏探针');
  });
});

describe('TurnEndActions', () => {
  it('shows the clock, copy and rollback/fork actions permanently at muted contrast and brightens on hover', async () => {
    const { TurnEndActions } = await import('./TurnEndRow');
    render(<TurnEndActions finishedAt={1} copyText="x" actions={<button type="button">回退</button>} />);
    const actions = screen.getByTestId('turn-end-actions');
    expect(actions.className).not.toContain('opacity-0');
    expect(actions.className).toContain('text-faint-foreground');
    expect(actions).toContainElement(screen.getByRole('button', { name: '回退' }));
    expect(actions).toContainElement(screen.getByTestId('turn-end-copy'));
    expect(screen.getByTestId('turn-end-copy').className).toContain('hover:text-foreground');
  });
});

describe('tool labels for current backend formats', () => {
  const tool = (over: Parameters<typeof makeToolStep>[0]) =>
    makeToolStep({ toolCallId: 't', name: 'x', toolKind: 'other', title: 'x', ...over });

  it('names every swarm tool and skips the ones that already post a board event', () => {
    expect(humanizeToolName('mcp__swarm__read_review_candidate', '').label).toBe('查看候选提交');
    expect(humanizeToolName('swarm.experience_get', '').label).toBe('查阅经验');
    expect(isEventBackedSwarmStep(tool({ name: 'mcp_swarm_submit_for_review' }))).toBe(true);
    expect(isEventBackedSwarmStep(tool({ name: 'swarm.experience_get' }))).toBe(false);
  });

  it('shows only the readable part of a tool error', () => {
    expect(
      summarizeToolError('{"error":"ids 至少需要包含 1 个经验编号","code":-32000} This tool\'s input schema was not in your prompt'),
    ).toBe('ids 至少需要包含 1 个经验编号');
    expect(summarizeToolError('<tool_use_error>InputValidationError: bad JSON\nmore</tool_use_error>')).toBe(
      'InputValidationError: bad JSON',
    );
  });

  it('drops the "Run" prefix Antigravity puts on its own tools', () => {
    expect(humanizeToolName('update_steps', 'Run update_steps').label).toBe('更新计划');
    expect(humanizeToolName('fetch_docs', 'Run fetch_docs').label).toBe('fetch_docs');
  });

  it('reads Codex apply_patch file lists as an edit', () => {
    const diff = extractEditDiff(
      tool({
        name: 'apply_patch',
        toolKind: 'edit',
        input: [
          { path: '/r/a.ts', kind: { type: 'add' }, diff: 'one\ntwo\n' },
          { path: '/r/b.ts', kind: { type: 'update', move_path: null }, diff: '@@ -1 +1 @@\n-x\n+y\n' },
        ],
      }),
    );
    expect(diff).toMatchObject({ shortName: 'a.ts 等 2 个文件', additions: 3, deletions: 1, editCount: 2 });
  });
});
