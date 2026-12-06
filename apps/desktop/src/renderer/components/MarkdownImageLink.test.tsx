import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { MarkdownContent } from './MarkdownContent';

describe('markdown local image links', () => {
  it('renders a link to a local image file as an image thumbnail', () => {
    render(<MarkdownContent content={'预览：[a.png](/Users/me/a.png)'} />);
    expect(screen.getAllByTestId(/^markdown-image/).length).toBe(1);
    expect(screen.queryByTestId('markdown-file-link')).toBeNull();
  });

  it('keeps non-image local files as links', () => {
    render(<MarkdownContent content={'[a.ts](/Users/me/a.ts)'} />);
    expect(screen.getByTestId('markdown-file-link')).toBeTruthy();
  });

  it('keeps image links as links in inline mode', () => {
    render(<MarkdownContent inline content={'[a.png](/Users/me/a.png)'} />);
    expect(screen.queryAllByTestId(/^markdown-image/).length).toBe(0);
  });
});
