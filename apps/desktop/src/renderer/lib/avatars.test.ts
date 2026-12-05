import { describe, expect, it } from 'vitest';
import { seatInitials } from './avatars';

describe('seatInitials', () => {
  it('keeps seats with a shared prefix distinguishable', () => {
    expect(seatInitials('ui-core')).toBe('UC');
    expect(seatInitials('ui-views')).toBe('UV');
    expect(seatInitials('ui-reviewer')).toBe('UR');
    expect(seatInitials('kernel_eng')).toBe('KE');
  });

  it('uses a single glyph for single-word and CJK handles', () => {
    expect(seatInitials('codex')).toBe('C');
    expect(seatInitials('审查官')).toBe('审');
    expect(seatInitials('前端-设计')).toBe('前');
    expect(seatInitials('  ')).toBe('?');
  });
});
