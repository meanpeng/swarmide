import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const created: { opts: Record<string, unknown>; states: string[]; colors: string[]; destroyed: boolean }[] = [];
vi.mock('./grokbot/grokbot.js', async (importOriginal) => {
  const real = (await importOriginal<typeof import('./grokbot/grokbot.js')>()).default;
  class FakeBot {
    static SHAPES = real.SHAPES;
    static COLORS = real.COLORS;
    static shapePath = real.shapePath;
    state: string;
    rec: (typeof created)[number];
    constructor(host: Element, opts: Record<string, unknown>) {
      host.appendChild(document.createElementNS('http://www.w3.org/2000/svg', 'svg'));
      this.state = String(opts.state);
      this.rec = { opts, states: [this.state], colors: [String(opts.color)], destroyed: false };
      created.push(this.rec);
    }
    setState(s: string) {
      this.state = s;
      this.rec.states.push(s);
      return this;
    }
    setColor(c: string) {
      this.rec.colors.push(c);
      return this;
    }
    setShape() {
      return this;
    }
    setSize() {
      return this;
    }
    intro() {
      return this;
    }
    destroy() {
      this.rec.destroyed = true;
    }
  }
  return { default: FakeBot };
});

import { SeatAvatar } from './seatAvatar';

describe('live avatars', () => {
  beforeEach(() => {
    created.length = 0;
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} }));
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('follow the member: working while running, a short done bounce, then idle', () => {
    const { rerender, container } = render(<SeatAvatar handle="后端大师" runtime="running" />);
    expect(created).toHaveLength(1);
    expect(created[0]!.opts.state).toBe('working');
    expect(container.querySelector('[data-testid="seat-avatar-svg"]')).toBeInTheDocument();

    rerender(<SeatAvatar handle="后端大师" runtime="idle" />);
    expect(created[0]!.states.at(-1)).toBe('done');
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(created[0]!.states.at(-1)).toBe('idle');
  });

  it('map approvals, quota, errors and queueing onto distinct states', () => {
    const { rerender } = render(<SeatAvatar handle="审查官" runtime="awaiting_approval" />);
    for (const [runtime, state] of [
      ['quota_blocked', 'sleeping'],
      ['failed', 'sad'],
      ['queued', 'typing'],
    ] as const) {
      rerender(<SeatAvatar handle="审查官" runtime={runtime} />);
      expect(created[0]!.states.at(-1)).toBe(state);
    }
    expect(created[0]!.states[0]).toBe('alert');
  });

  it('a mood overrides the runtime, and identity-only avatars never start a bot', () => {
    render(
      <>
        <SeatAvatar handle="主控" runtime="idle" mood="listening" />
        <SeatAvatar handle="甲" />
      </>,
    );
    expect(created).toHaveLength(1);
    expect(created[0]!.opts.state).toBe('listening');
    expect(created[0]!.opts.color).toBe('black');
  });

  it('reduced motion keeps every avatar static', () => {
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: q.includes('reduce'),
      media: q,
      addEventListener() {},
      removeEventListener() {},
    }));
    render(<SeatAvatar handle="后端大师" runtime="running" />);
    expect(created).toHaveLength(0);
  });
});
