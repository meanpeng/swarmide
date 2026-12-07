import { describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useSwarmSelector } from '../store/SwarmContext';
import { SeatAvatar } from '../lib/avatars';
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
  it('draws the lead as a theme-coloured ball, gives members a stable shape, and shows state through the eyes', () => {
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
    expect(spans[1]!.querySelector('circle')!.getAttribute('style')).toContain('var(--bot-lead)');
    expect(spans[1]!.getAttribute('title')).toBeNull();

    expect(spans[2]!.getAttribute('data-avatar-shape')).toBe(spans[0]!.getAttribute('data-avatar-shape'));
    expect(spans[2]!.getAttribute('data-avatar-state')).toBe('blocked');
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

    for (const [idx, expected] of [[0, `chat:${seed.backendId}`], [3, `chat:${seed.reviewerId}`], [2, 'chat:lead']] as const) {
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
      '后端大师', '审查官', '界面核心', '内核开发', '消融评测', '规则落地', '体验补全', '界面视图',
    ]);
  });
});
