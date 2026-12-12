import { describe, expect, it } from 'vitest';
import { seatInitials } from './avatars';

describe('seatInitials', () => {
  it.each([
    ['ui-core', 'UC'],
    ['ui-views', 'UV'],
    ['ui-reviewer', 'UR'],
    ['kernel_eng', 'KE'],
    ['codex', 'C'],
    ['审查官', '审'],
    ['前端-设计', '前'],
    ['  ', '?'],
  ])('seatInitials(%j) -> %j', (handle, expected) => {
    expect(seatInitials(handle)).toBe(expected);
  });
});
