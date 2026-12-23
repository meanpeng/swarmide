import { describe, expect, it } from 'vitest';
import type { ReviewBlocker } from '@swarmide/shared';
import { blockerAuthor, type DeliveryEntry } from './deliveryView';

const blocker = (why: string): ReviewBlocker => ({ file: 'src/a.ts', line: 3, why, repro: 'run it' });
const delivery = (verdict: 'approve' | 'changes_requested', own: ReviewBlocker[]) =>
  ({
    latestVerdict: { verdict, checkerHandle: '审查乙', blockers: own },
    blockers: [blocker('甲的意见'), ...own],
  }) as unknown as DeliveryEntry;

describe('blockerAuthor', () => {
  it('names the latest reviewer only for blockers in their own verdict', () => {
    const d = delivery('changes_requested', [blocker('乙的意见')]);
    expect(blockerAuthor(d, blocker('乙的意见'))).toBe('审查乙');
    expect(blockerAuthor(d, blocker('甲的意见'))).toBeUndefined();
  });

  it('names nobody when the latest reviewer approved or no verdict exists', () => {
    expect(blockerAuthor(delivery('approve', []), blocker('甲的意见'))).toBeUndefined();
    expect(blockerAuthor({ latestVerdict: null } as DeliveryEntry, blocker('甲的意见'))).toBeUndefined();
  });
});
