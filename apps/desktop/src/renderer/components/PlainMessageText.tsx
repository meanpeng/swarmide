import { Fragment, memo, type ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { openLocalFile, showFileContextMenu } from '../lib/localFileOpener';
import { formatLocalFileTitle, parseLocalFileLink } from '../lib/localFileLink';

const TOKEN_RE =
  /\[([^\]\n]+)\]\(((?:file:\/\/|https?:\/\/|\/)[^\s)]+)\)|((?:https?|file):\/\/[A-Za-z0-9\-._~:/?#@!$&'*+,;=%]*[A-Za-z0-9\-_~/#@$&*+=%])|(@[一-龥A-Za-z0-9_-]+)/g;
const LINK_CLASS = 'cursor-pointer text-info-subtle-foreground underline decoration-info/40 underline-offset-2 hover:text-info';

function LinkToken({ href, label }: { href: string; label: string }) {
  const local = parseLocalFileLink(href);
  if (local) {
    return (
      <a
        href="#local-file"
        title={formatLocalFileTitle(local)}
        data-testid="markdown-file-link"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          openLocalFile(local.path, local.line);
        }}
        onContextMenu={(e) => showFileContextMenu(e, { path: local.path, line: local.line })}
        className={LINK_CLASS}
      >
        {label}
      </a>
    );
  }
  if (!/^https?:\/\//i.test(href)) return <>{label}</>;
  return <a href={href} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} className={LINK_CLASS}>{label}</a>;
}

export function tokenizePlainMessage(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let key = 0;
  for (const m of text.matchAll(TOKEN_RE)) {
    const start = m.index ?? 0;
    if (m[4] && start > 0 && /[A-Za-z0-9._-]/.test(text[start - 1]!)) continue;
    if (start > last) out.push(<Fragment key={key++}>{text.slice(last, start)}</Fragment>);
    if (m[1] && m[2]) out.push(<LinkToken key={key++} href={m[2]} label={m[1]} />);
    else if (m[3]) out.push(<LinkToken key={key++} href={m[3]} label={m[3]} />);
    else if (m[4]) out.push(<span key={key++} data-testid="markdown-mention" className="font-medium text-info-subtle-foreground">{m[4]}</span>);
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
