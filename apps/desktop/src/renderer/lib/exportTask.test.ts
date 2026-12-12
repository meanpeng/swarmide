import { describe, expect, it } from 'vitest';
import type { BoardEvent, Seat, Task } from '@swarmide/shared';
import { taskExportFilename, taskToMarkdown } from './exportTask';
import { buildLineCommentMessage } from './lineComment';

const task = {
  id: 't1',
  title: '修复 登录/Bug',
  status: 'active',
  projectDir: '/p',
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_100_000,
} as unknown as Task;
const seat = (id: string, handle: string, role: 'lead' | 'member') =>
  ({
    id,
    handle,
    role,
    lifecycle: 'active',
    model: { backend: 'claude', modelId: 'sonnet' },
    charter: { responsibility: '写\n代码' },
  }) as unknown as Seat;
const ev = (seq: number, kind: BoardEvent['kind'], body: string, from: BoardEvent['from']): BoardEvent =>
  ({
    taskId: 't1',
    seq,
    kind,
    from,
    to: [],
    body,
    refs: [],
    fromSnapshot: null,
    payload: null,
    turnId: null,
    createdAt: 1_700_000_000_000 + seq * 1000,
  }) as unknown as BoardEvent;

describe('taskToMarkdown', () => {
  const seats = [seat('s1', '主控', 'lead'), seat('s2', 'alice', 'member')];

  it('renders header, members and events in seq order with actor names', () => {
    const md = taskToMarkdown(task, seats, [
      ev(2, 'agent_message', '完成了', { kind: 'seat', seatId: 's2' as never }),
      ev(1, 'user_message', '开始吧', { kind: 'user' }),
      ev(3, 'review_verdict', 'LGTM', { kind: 'seat', seatId: 's1' as never }),
    ]);
    expect(md.startsWith('# 修复 登录/Bug\n')).toBe(true);
    expect(md).toContain('- @alice（成员，claude/sonnet）：写 代码');
    expect(md.indexOf('#1 用户')).toBeLessThan(md.indexOf('#2 alice'));
    expect(md).toContain('### #3 主控 · 审查结论');
    expect(md).toContain('开始吧');
    expect(md.endsWith('\n')).toBe(true);
  });

  it('uses a longer fence when body contains code fences, skips empty bodies, handles empty list and sanitizes filenames', () => {
    const md = taskToMarkdown(task, seats, [
      ev(1, 'agent_message', '```js\nx\n```', { kind: 'user' }),
      ev(2, 'system', '   ', { kind: 'kernel' }),
    ]);
    expect(md).toContain('````markdown\n```js\nx\n```\n````');
    expect(md).not.toContain('#2');
    expect(taskToMarkdown(task, seats, [])).toContain('_（暂无记录）_');
    expect(taskExportFilename(task)).toBe('修复 登录 Bug.md');
    expect(taskExportFilename({ id: 't9' as never, title: '  ' })).toBe('t9.md');
  });
});

describe('buildLineCommentMessage', () => {
  it('mentions author at offset 0, quotes the line, and truncates very long lines', () => {
    const { text, mentions } = buildLineCommentMessage({
      authorHandle: 'alice',
      authorSeatId: 's2',
      filePath: 'src/a.ts',
      line: 12,
      lineText: 'const x = 1;',
      comment: ' 这里要判空 ',
    });
    expect(text.slice(mentions[0]!.start, mentions[0]!.end)).toBe('@alice');
    expect(text).toContain('`src/a.ts` 第 12 行');
    expect(text).toContain('> const x = 1;');
    expect(text.endsWith('这里要判空')).toBe(true);

    const { text: longText } = buildLineCommentMessage({
      authorHandle: 'a',
      authorSeatId: 's',
      filePath: 'f',
      line: 1,
      lineText: 'x'.repeat(500),
      comment: 'c',
    });
    expect(longText).toContain('x'.repeat(200) + '…');
    expect(longText).not.toContain('x'.repeat(201));
  });
});
