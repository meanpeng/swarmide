import { describe, expect, it } from 'vitest';
import type { BoardEvent } from '@swarmide/shared';
import { summarizeTurnChanges } from './TurnChangeSummary';
import { readTurnEnd } from './TurnEndRow';
import { previewText } from './TurnMinimap';

function agentEvent(steps: unknown[]): BoardEvent {
  return {
    taskId: 't' as never,
    seq: 1 as never,
    kind: 'agent_message',
    from: { kind: 'seat', seatId: 's' as never },
    to: [],
    body: '',
    refs: [],
    fromSnapshot: null,
    payload: { steps },
    turnId: 'turn-1' as never,
    createdAt: 0,
  };
}

const edit = (path: string, oldStr: string, newStr: string, status = 'completed') => ({
  kind: 'tool',
  toolCallId: `${path}-${status}-${newStr.length}`,
  name: 'Edit',
  toolKind: 'edit',
  title: `Edit ${path}`,
  status,
  input: { file_path: path, old_string: oldStr, new_string: newStr },
});

describe('turn summary helpers', () => {
  it('sums successful edits per file across the turn and ignores failed ones', () => {
    const changes = summarizeTurnChanges([
      agentEvent([edit('/r/a.ts', 'x', 'y\nz')]),
      agentEvent([edit('/r/a.ts', 'q', 'w'), edit('/r/b.ts', 'm', 'n', 'failed')]),
    ]);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ path: '/r/a.ts', name: 'a.ts' });
    expect(changes[0]!.additions).toBeGreaterThanOrEqual(3);
  });

  it('reads the turn outcome only when the kernel recorded one', () => {
    expect(readTurnEnd({ steps: [], turnEnd: { stopReason: 'interrupted', durationMs: 4200 } })).toEqual({
      stopReason: 'interrupted',
      durationMs: 4200,
    });
    expect(readTurnEnd({ steps: [] })).toBeNull();
    expect(readTurnEnd(null)).toBeNull();
  });

  it('builds a plain one-line preview for the turn markers', () => {
    expect(previewText('## 结论\n**已修复** `a.ts`，见 [文档](https://x.y)\n```ts\ncode\n```')).toBe(
      '结论 已修复 a.ts，见 文档',
    );
  });
});
