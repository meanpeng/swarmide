import { describe, expect, it } from 'vitest';
import { readTurnEnd } from './TurnEndRow';
import { previewText } from './TurnMinimap';

describe('turn summary helpers', () => {
  it('reads the turn outcome only when the kernel recorded one', () => {
    expect(readTurnEnd({ steps: [], turnEnd: { stopReason: 'interrupted', durationMs: 4200 } })).toEqual({
      stopReason: 'interrupted',
      durationMs: 4200,
    });
    expect(readTurnEnd({ steps: [] })).toBeNull();
    expect(readTurnEnd(null)).toBeNull();
  });

  it('builds a plain one-line preview for the turn markers', () => {
    expect(previewText('## 结论\n**已修复** `a.ts`，见 [文档](https://x.y)\n```ts\ncode\n```')).toBe('结论 已修复 a.ts，见 文档');
  });
});
