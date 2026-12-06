import { describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { type TaskId, type TaskSummary } from '@swarmide/shared';
import { SwarmProvider, useSwarmSelector } from '../store/SwarmContext';
import { SeatAvatar } from '../lib/avatars';
import { MarkdownContent } from './MarkdownContent';
import { PlainMessageText } from './PlainMessageText';
import { groupTasksByWorkspace } from './Sidebar';
import { createKernelTestHarness, seedStandardWorkspace } from '../test/kernelTestHarness';

function FocusProbe() {
  const focusSeatId = useSwarmSelector((s) => s.focusSeatId);
  const centerTab = useSwarmSelector((s) => s.centerTab);
  return <div data-testid="focus-probe">{`${centerTab}:${focusSeatId ?? 'lead'}`}</div>;
}

describe('SeatAvatar (pixel monsters), SeatMention jump & Sidebar workspace avatars', () => {
  it('renders pixel monster SVG with squircle default, circle in capsules, gentle size bump, and status dots', () => {
    const { container } = render(
      <div>
        <SeatAvatar handle="后端大师" size={18} runtime="running" />
        <SeatAvatar handle="主控" size={32} shape="circle" />
        <SeatAvatar handle="点子王" size={12} glyph={false} />
      </div>,
    );
    const spans = Array.from(container.querySelectorAll('span[aria-hidden="true"]')) as HTMLElement[];
    expect(spans).toHaveLength(3);
    expect(spans[0]!.style.width).toBe('20px');
    expect(spans[0]!.getAttribute('data-avatar-shape')).toBe('squircle');
    expect(spans[0]!.querySelector('[data-testid="pixel-monster-svg"]')).toBeInTheDocument();
    expect(spans[0]!.querySelector('[title="运行中"]')).toBeInTheDocument();

    expect(spans[1]!.style.width).toBe('36px');
    expect(spans[1]!.getAttribute('data-avatar-shape')).toBe('circle');
    expect(spans[1]!.className).toContain('rounded-full');

    expect(spans[2]!.style.width).toBe('12px');
    expect(spans[2]!.querySelector('svg')).toBeNull();
  });

  it('renders circle inline pixel avatar before matched @seat mentions and jumps to member session on click', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    const user = userEvent.setup();

    render(
      <SwarmProvider injectedClient={h.client}>
        <FocusProbe />
        <MarkdownContent content="请 @后端大师 和 @未知成员 看下接口，完成后通知 @主控" />
        <PlainMessageText text="同步 @审查官 复核" />
      </SwarmProvider>,
    );

    await waitFor(() => {
      const mentions = screen.getAllByTestId('markdown-mention');
      expect(mentions[0]!.tagName).toBe('BUTTON');
    });

    const mentions = screen.getAllByTestId('markdown-mention');
    expect(mentions.map((el) => el.textContent)).toEqual(['@后端大师', '@未知成员', '@主控', '@审查官']);

    // Matched seat mentions carry inline circular pixel monster avatar; unknown mention stays plain span
    expect(mentions[0]!.querySelector('[data-avatar-shape="circle"]')).toBeInTheDocument();
    expect(mentions[0]!.querySelector('[data-testid="pixel-monster-svg"]')).toBeInTheDocument();
    expect(mentions[1]!.tagName).toBe('SPAN');
    expect(mentions[1]!.querySelector('svg')).toBeNull();
    expect(mentions[3]!.tagName).toBe('BUTTON');
    expect(mentions[3]!.querySelector('[data-testid="pixel-monster-svg"]')).toBeInTheDocument();

    await user.click(mentions[0]!);
    expect(screen.getByTestId('focus-probe')).toHaveTextContent(`chat:${seed.backendId}`);

    await user.click(mentions[3]!);
    expect(screen.getByTestId('focus-probe')).toHaveTextContent(`chat:${seed.reviewerId}`);

    await user.click(mentions[2]!);
    expect(screen.getByTestId('focus-probe')).toHaveTextContent('chat:lead');
  });

  it('aggregates deduplicated workspace memberHandles for the sidebar header avatar stack', () => {
    const mkTask = (id: string, memberHandles: string[], updatedAt: number): TaskSummary => ({
      id: id as TaskId,
      title: id,
      projectDir: '/tmp/demo-repo',
      status: 'active',
      updatedAt,
      memberHandles,
      anyRunning: false,
      pendingApprovals: 0,
      pendingDecisionGates: 0,
      failedSeatCount: 0,
    });
    const groups = groupTasksByWorkspace([
      mkTask('t1', ['后端大师', '审查官', '界面核心', '内核开发'], 200),
      mkTask('t2', ['审查官', '消融评测', '规则落地', '体验补全', '界面视图'], 100),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.memberHandles).toEqual([
      '后端大师', '审查官', '界面核心', '内核开发', '消融评测', '规则落地', '体验补全', '界面视图',
    ]);
  });
});
