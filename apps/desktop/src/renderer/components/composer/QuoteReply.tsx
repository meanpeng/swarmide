import { useEffect, useState } from 'react';
import type { TaskId } from '@swarmide/shared';
import { useDraftBook } from './drafts';
import { Button } from '../ui';

export function QuoteReply({ taskId }: { taskId: TaskId }) {
  const book = useDraftBook();
  const [quote, setQuote] = useState<{ text: string; left: number; top: number } | null>(null);
  useEffect(() => {
    const clear = () => setQuote(null);
    const show = () => {
      const selection = window.getSelection();
      if (!selection?.rangeCount || selection.isCollapsed) return clear();
      const range = selection.getRangeAt(0);
      const parent = range.commonAncestorContainer;
      if (!(parent instanceof Element ? parent : parent.parentElement)?.closest('[data-reply]')) return clear();
      const box = range.getBoundingClientRect?.() ?? { left: 0, top: 36 };
      setQuote({ text: selection.toString(), left: Math.max(0, Math.min(innerWidth - 72, box.left)), top: Math.max(0, box.top - 36) });
    };
    document.addEventListener('selectionchange', show);
    document.addEventListener('scroll', clear, true);
    return () => {
      document.removeEventListener('selectionchange', show);
      document.removeEventListener('scroll', clear, true);
    };
  }, []);
  return quote ? (
    <Button
      size="sm"
      className="fixed z-50"
      style={{ left: quote.left, top: quote.top }}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => {
        book.append(taskId, {
          text:
            quote.text
              .split(/\r\n?|\n/)
              .map((line) => '> ' + line)
              .join('\n') + '\n\n',
        });
        window.getSelection()?.removeAllRanges();
        setQuote(null);
      }}
    >
      引用
    </Button>
  ) : null;
}
