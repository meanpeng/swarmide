import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SwarmDesktopApi } from '../../shared/desktopApi';
import { MarkdownContent } from './MarkdownContent';
import { BoardEventLog } from './BoardEventLog';
import { parseLineAnchor, parseLocalFileLink } from '../lib/localFileLink';
import { validateOpenFileArgs } from '../../main/openFileAt';

vi.mock('electron', () => ({ shell: { showItemInFolder: vi.fn() } }));

const boardState = vi.hoisted(() => ({
  value: null as unknown,
}));
vi.mock('../store/SwarmContext', () => ({
  useSwarm: () => boardState.value,
  useSwarmActions: () => boardState.value,
  useSwarmSelector: (sel: (s: unknown) => unknown) => sel(boardState.value),
}));

afterEach(() => {
  delete window.swarmDesktop;
});

describe('local file links in markdown', () => {
  const href = 'file:///Users/xxx/swarmIDE/packages/kernel/src/orchestrator/orchestrator.ts#L1341-L1362';

  it('renders file:// links as clickable anchors instead of [blocked]', () => {
    const { container } = render(<MarkdownContent content={`见 [orchestrator.ts](${href})`} />);
    expect(container.textContent).not.toContain('[blocked]');
    const link = screen.getByTestId('markdown-file-link');
    expect(link.tagName).toBe('A');
    expect(link).toHaveTextContent('orchestrator.ts');
    expect(link.getAttribute('title')).toBe(
      '/Users/xxx/swarmIDE/packages/kernel/src/orchestrator/orchestrator.ts:1341',
    );
  });

  it('click calls openFileAt with decoded path and start line', async () => {
    const openFileAt = vi.fn().mockResolvedValue({ ok: true });
    window.swarmDesktop = { openFileAt } as unknown as SwarmDesktopApi;
    render(<MarkdownContent content={`[a b](file:///Users/x/my%20dir/a.ts#L12-L30)`} />);
    await userEvent.click(screen.getByTestId('markdown-file-link'));
    expect(openFileAt).toHaveBeenCalledWith('/Users/x/my dir/a.ts', 12);
  });

  it('click is a harmless no-op without the desktop bridge', async () => {
    render(<MarkdownContent content={`[a](${href})`} />);
    await userEvent.click(screen.getByTestId('markdown-file-link'));
  });

  it('treats absolute path links as local files and keeps https external', () => {
    render(<MarkdownContent content="[p](/Users/x/b.ts#L3) [web](https://example.com/x)" />);
    expect(screen.getAllByTestId('markdown-file-link')).toHaveLength(1);
    const web = screen.getByText('web').closest('a');
    expect(web?.getAttribute('href')).toBe('https://example.com/x');
    expect(web?.getAttribute('target')).toBe('_blank');
  });

  it('still blocks javascript: links', () => {
    const { container } = render(<MarkdownContent content="[evil](javascript:alert(1))" />);
    expect(container.querySelector('a')).toBeNull();
    expect(container.innerHTML).not.toContain('javascript:');
    expect(screen.queryByTestId('markdown-file-link')).toBeNull();
  });

  it('parses line anchors', () => {
    expect(parseLineAnchor('#L12')).toBe(12);
    expect(parseLineAnchor('#L12-L30')).toBe(12);
    expect(parseLineAnchor('#L12C3-L14C1')).toBe(12);
    expect(parseLineAnchor('#section')).toBeUndefined();
    expect(parseLineAnchor('#L0')).toBeUndefined();
    expect(parseLocalFileLink('file:///a/b.ts#L5-L9')).toEqual({ path: '/a/b.ts', line: 5 });
    expect(parseLocalFileLink('/a/b.ts')).toEqual({ path: '/a/b.ts' });
    expect(parseLocalFileLink('javascript:alert(1)')).toBeNull();
    expect(parseLocalFileLink('https://x.com/a')).toBeNull();
    expect(parseLocalFileLink('relative/a.ts')).toBeNull();
    expect(parseLocalFileLink('file://evil-host/a.ts')).toBeNull();
  });
});

describe('main-process openFileAt validation', () => {
  it('accepts only absolute existing files', () => {
    expect(validateOpenFileArgs('relative.ts', 1).ok).toBe(false);
    expect(validateOpenFileArgs('/definitely/not/here.ts', 1).ok).toBe(false);
    expect(validateOpenFileArgs('/', 1).ok).toBe(false);
    expect(validateOpenFileArgs(42, 1).ok).toBe(false);
    const selfPath = fileURLToPath(import.meta.url);
    const ok = validateOpenFileArgs(selfPath, 7);
    expect(ok).toMatchObject({ ok: true, line: 7 });
    expect(validateOpenFileArgs(selfPath, -1)).not.toHaveProperty('line');
  });
});

describe('BoardEventLog markdown body', () => {
  it('renders event bodies as markdown', () => {
    boardState.value = {
      snapshot: { seats: [] },
      boardEvents: [
        {
          seq: 1,
          kind: 'agent_message',
          from: { kind: 'system' },
          to: [],
          refs: [],
          createdAt: Date.now(),
          body: '### 标题\n\n**加粗** 见 [x.ts](file:///Users/x/x.ts#L2)',
        },
      ],
      highlightedSeq: null,
      jumpToSeq: vi.fn(),
    };
    const { container } = render(<BoardEventLog />);
    expect(container.querySelector('h3')).toHaveTextContent('标题');
    expect(container.querySelector('strong')).toHaveTextContent('加粗');
    expect(container.textContent).not.toContain('###');
    expect(container.textContent).not.toContain('file://');
    expect(screen.getByTestId('markdown-file-link')).toBeInTheDocument();
  });
});
