import { Fragment, memo, type ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { LocalFileAnchor } from './MarkdownContent';
import { SeatMention } from './SeatMention';

const TOKEN_RE =
  /\[([^\]\n]+)\]\(((?:file:\/\/|https?:\/\/|\/)[^\s)]+)\)|((?:https?|file):\/\/[A-Za-z0-9\-._~:/?#@!$&'*+,;=%]*[A-Za-z0-9\-_~/#@$&*+=%])|(@[一-龥A-Za-z0-9_-]+)/g;

export function tokenizePlainMessage(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0,
    key = 0;
  for (const m of text.matchAll(TOKEN_RE)) {
    const start = m.index ?? 0;
    if (m[4] && start > 0 && /[A-Za-z0-9._-]/.test(text[start - 1]!)) continue;
    if (start > last) out.push(<Fragment key={key++}>{text.slice(last, start)}</Fragment>);
    if (m[1] && m[2])
      out.push(
        <LocalFileAnchor key={key++} href={m[2]} allowUnknownScheme={false}>
          {m[1]}
        </LocalFileAnchor>,
      );
    else if (m[3])
      out.push(
        <LocalFileAnchor key={key++} href={m[3]} allowUnknownScheme={false}>
          {m[3]}
        </LocalFileAnchor>,
      );
    else if (m[4]) out.push(<SeatMention key={key++} token={m[4]} />);
    last = start + m[0].length;
  }
  if (last < text.length) out.push(<Fragment key={key++}>{text.slice(last)}</Fragment>);
  return out;
}

export const PlainMessageText = memo(function PlainMessageText({ text, className }: { text: string; className?: string }) {
  return (
    <div data-testid="plain-message-text" className={cn('whitespace-pre-wrap break-words [overflow-wrap:anywhere]', className)}>
      {tokenizePlainMessage(text.replace(/\s+$/, ''))}
    </div>
  );
});
