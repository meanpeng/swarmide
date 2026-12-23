import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SwarmDesktopApi } from '../../shared/desktopApi';
import { LinkBaseDirContext, MarkdownContent } from './MarkdownContent';
import { BoardEventLog } from './BoardEventLog';
import { parseLineAnchor, parseLocalFileLink } from '../lib/localFileLink';
import { validateOpenFileArgs } from '../../main/openFileAt';

vi.mock('electron', () => ({ shell: { showItemInFolder: vi.fn() } }));

const boardState = vi.hoisted(() => ({ value: null as unknown }));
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
    expect(link.getAttribute('title')).toBe('/Users/xxx/swarmIDE/packages/kernel/src/orchestrator/orchestrator.ts:1341');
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

  it('resolves relative links against the base directory and leaves other links alone', async () => {
    const openFileAt = vi.fn().mockResolvedValue({ ok: true });
    window.swarmDesktop = { openFileAt } as unknown as SwarmDesktopApi;
    render(
      <LinkBaseDirContext.Provider value="/Users/x/proj/docs">
        <MarkdownContent content="[a](./dist/game%201.html#L3) [b](../README.md) [c](src/a.ts) [web](https://example.com/x) [top](#top)" />
      </LinkBaseDirContext.Provider>,
    );
    const links = screen.getAllByTestId('markdown-file-link');
    expect(links.map((l) => l.getAttribute('title'))).toEqual([
      '/Users/x/proj/docs/dist/game 1.html:3',
      '/Users/x/proj/README.md',
      '/Users/x/proj/docs/src/a.ts',
    ]);
    await userEvent.click(links[0]!);
    expect(openFileAt).toHaveBeenCalledWith('/Users/x/proj/docs/dist/game 1.html', 3);
  });

  it('shows a relative link as plain text when there is no base directory', () => {
    const { container } = render(<MarkdownContent content="[a](./dist/game.html)" />);
    expect(container.textContent).toBe('a');
    expect(container.querySelector('a')).toBeNull();
  });

  it('still blocks javascript: links', () => {
    const { container } = render(<MarkdownContent content="[evil](javascript:alert(1))" />);
    expect(container.querySelector('a')).toBeNull();
    expect(container.innerHTML).not.toContain('javascript:');
    expect(screen.queryByTestId('markdown-file-link')).toBeNull();
  });

  it('parses line anchors', () => {
    for (const [raw, expected] of [
      ['#L12', 12],
      ['#L12-L30', 12],
      ['#L12C3-L14C1', 12],
      ['#section', undefined],
      ['#L0', undefined],
    ] as const)
      expect(parseLineAnchor(raw)).toBe(expected);
    for (const [hrefIn, expected] of [
      ['file:///a/b.ts#L5-L9', { path: '/a/b.ts', line: 5 }],
      ['/a/b.ts', { path: '/a/b.ts' }],
      ['javascript:alert(1)', null],
      ['https://x.com/a', null],
      ['relative/a.ts', null],
      ['file://evil-host/a.ts', null],
    ] as const)
      expect(parseLocalFileLink(hrefIn)).toEqual(expected);
  });
});

describe('main-process openFileAt validation', () => {
  it('accepts only absolute existing files', () => {
    for (const bad of ['relative.ts', '/definitely/not/here.ts', '/', 42]) {
      expect(validateOpenFileArgs(bad, 1).ok).toBe(false);
    }
    const selfPath = fileURLToPath(import.meta.url);
    expect(validateOpenFileArgs(selfPath, 7)).toMatchObject({ ok: true, line: 7 });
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
