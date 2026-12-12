import { describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useSwarmSelector } from '../store/SwarmContext';
import { AvatarSlotsProvider, AvatarStack, SeatAvatar } from '../lib/avatars';
import { MarkdownContent } from './MarkdownContent';
import { PlainMessageText } from './PlainMessageText';
import { groupTasksByWorkspace } from './Sidebar';
import { createKernelTestHarness, seedStandardWorkspace } from '../test/kernelTestHarness';
import { makeTaskSummary, renderWithSwarm } from '../test/componentTestHelpers';

function FocusProbe() {
  const focusSeatId = useSwarmSelector((s) => s.focusSeatId);
  const centerTab = useSwarmSelector((s) => s.centerTab);
  return <div data-testid="focus-probe">{`${centerTab}:${focusSeatId ?? 'lead'}`}</div>;
}

describe('SeatAvatar (Grok-style bots), SeatMention jump & Sidebar workspace avatars', () => {
  it('draws the lead as a theme-coloured ball, gives members a stable shape, and labels their state', () => {
    const { container } = render(
      <div>
        <SeatAvatar handle="后端大师" size={18} runtime="running" />
        <SeatAvatar handle="主控" size={32} />
        <SeatAvatar handle="后端大师" size={12} runtime="failed" />
      </div>,
    );
    const spans = Array.from(container.querySelectorAll('span[aria-hidden="true"]')) as HTMLElement[];
    expect(spans).toHaveLength(3);
    expect(spans[0]!.style.width).toBe('18px');
    expect(spans[0]!.getAttribute('data-avatar-state')).toBe('working');
    expect(spans[0]!.getAttribute('title')).toBe('运行中');
    expect(spans[0]!.querySelector('[data-testid="seat-avatar-svg"]')).toBeInTheDocument();

    expect(spans[1]!.style.width).toBe('32px');
    expect(spans[1]!.getAttribute('data-avatar-shape')).toBe('circle');
    expect(spans[1]!.querySelector('path')!.getAttribute('style')).toContain('var(--bot-lead)');
    expect(spans[1]!.getAttribute('title')).toBeNull();

    expect(spans[2]!.getAttribute('data-avatar-shape')).toBe(spans[0]!.getAttribute('data-avatar-shape'));
    expect(spans[2]!.getAttribute('data-avatar-state')).toBe('error');
    expect(spans[2]!.getAttribute('title')).toBe('出错');
  });

  it('renders an inline avatar before matched @seat mentions and jumps to member session on click', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    const user = userEvent.setup();

    renderWithSwarm(
      h.client,
      <>
        <FocusProbe />
        <MarkdownContent content="请 @后端大师 和 @未知成员 看下接口，完成后通知 @主控" />
        <PlainMessageText text="同步 @审查官 复核" />
      </>,
    );

    await waitFor(() => expect(screen.getAllByTestId('markdown-mention')[0]!.tagName).toBe('BUTTON'));
    const mentions = screen.getAllByTestId('markdown-mention');
    expect(mentions.map((el) => el.textContent)).toEqual(['@后端大师', '@未知成员', '@主控', '@审查官']);

    expect(mentions[0]!.querySelector('[data-testid="seat-avatar-svg"]')).toBeInTheDocument();
    expect(mentions[1]!.tagName).toBe('SPAN');
    expect(mentions[1]!.querySelector('svg')).toBeNull();
    expect(mentions[3]!.tagName).toBe('BUTTON');
    expect(mentions[3]!.querySelector('[data-testid="seat-avatar-svg"]')).toBeInTheDocument();

    for (const [idx, expected] of [
      [0, `chat:${seed.backendId}`],
      [3, `chat:${seed.reviewerId}`],
      [2, 'chat:lead'],
    ] as const) {
      await user.click(mentions[idx]!);
      expect(screen.getByTestId('focus-probe')).toHaveTextContent(expected);
    }
  });

  it('aggregates deduplicated workspace memberHandles for the sidebar header avatar stack', () => {
    const groups = groupTasksByWorkspace([
      makeTaskSummary('t1', { memberHandles: ['后端大师', '审查官', '界面核心', '内核开发'], updatedAt: 200 }),
      makeTaskSummary('t2', { memberHandles: ['审查官', '消融评测', '规则落地', '体验补全', '界面视图'], updatedAt: 100 }),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.memberHandles).toEqual([
      '后端大师',
      '审查官',
      '界面核心',
      '内核开发',
      '消融评测',
      '规则落地',
      '体验补全',
      '界面视图',
    ]);
  });

  it('the stack starts with the lead, and every later bot is cut out of the one before it', () => {
    render(<AvatarStack handles={['主控', '后端大师', '审查官']} cutout="var(--sidebar)" />);
    const bots = screen.getAllByTestId('seat-avatar-svg').map((svg) => svg.closest('[data-avatar-shape]')!.parentElement as HTMLElement);
    expect(bots).toHaveLength(3);
    expect(bots[0]!.querySelector('[data-avatar-shape]')).toHaveAttribute('data-avatar-shape', 'circle');
    expect(bots[0]!.style.filter).toBe('');
    for (const b of bots.slice(1)) expect(b.style.filter).toContain('var(--sidebar)');
  });

  it('within a project every member gets its own shape and colour, none of them the lead circle', () => {
    const handles = ['甲', '乙', '丙', '丁', '戊', '己', '庚', '辛'];
    render(
      <AvatarSlotsProvider value={Object.fromEntries(handles.map((h, i) => [h, i]))}>
        {handles.map((h) => (
          <SeatAvatar key={h} handle={h} />
        ))}
      </AvatarSlotsProvider>,
    );
    const looks = screen.getAllByTestId('seat-avatar-svg').map((svg) => {
      const shape = svg.closest('[data-avatar-shape]')!.getAttribute('data-avatar-shape');
      const fill = (svg.firstElementChild as SVGElement).style.fill;
      return { shape, fill };
    });
    expect(new Set(looks.map((l) => `${l.shape}|${l.fill}`)).size).toBe(handles.length);
    expect(new Set(looks.slice(0, 7).map((l) => l.shape)).size).toBe(7);
    expect(looks.some((l) => l.shape === 'circle')).toBe(false);
  });

  it('a member without a slot (e.g. still proposed) never borrows a look a numbered member already wears', () => {
    const slots = Object.fromEntries(Array.from({ length: 35 }, (_, i) => [`成员${i}`, i]));
    render(
      <AvatarSlotsProvider value={slots}>
        {[...Object.keys(slots), '候选人'].map((h) => (
          <SeatAvatar key={h} handle={h} />
        ))}
      </AvatarSlotsProvider>,
    );
    const looks = screen.getAllByTestId('seat-avatar-svg').map((svg) => {
      const shape = svg.closest('[data-avatar-shape]')!.getAttribute('data-avatar-shape');
      return `${shape}|${(svg.firstElementChild as SVGElement).style.fill}`;
    });
    expect(new Set(looks).size).toBe(36);
  });
});
