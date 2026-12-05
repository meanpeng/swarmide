import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { PlainMessageText } from './PlainMessageText';

describe('PlainMessageText', () => {
  it('keeps pasted logs verbatim, including indentation and markdown syntax', () => {
    const log = 'Error: boom\n    at run (/x.js:1:2)\n**not bold** `not code`';
    render(<PlainMessageText text={log} />);
    expect(screen.getByTestId('plain-message-text').textContent).toBe(log);
    expect(document.querySelector('strong, code, pre')).toBeNull();
  });

  it('links urls without swallowing trailing punctuation, and skips emails', () => {
    render(<PlainMessageText text={'见 https://example.com/a。联系 me@corp.com 或 @ui-core'} />);
    const link = screen.getByRole('link', { name: 'https://example.com/a' });
    expect(link).toHaveAttribute('href', 'https://example.com/a');
    const mentions = screen.getAllByTestId('markdown-mention');
    expect(mentions).toHaveLength(1);
    expect(mentions[0]).toHaveTextContent('@ui-core');
  });

  it('turns composer file references into openable links', () => {
    render(<PlainMessageText text={'看 [cache.ts](file:///Users/x/cache.ts#L8)'} />);
    expect(screen.getByTestId('markdown-file-link')).toHaveTextContent('cache.ts');
    expect(screen.getByTestId('markdown-file-link')).toHaveAttribute('title', '/Users/x/cache.ts:8');
  });
});
