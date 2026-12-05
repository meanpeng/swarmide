import { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { cn } from '@/lib/utils';
import { formatClockTime } from '../../lib/metricsFormat';

function fullTimestamp(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function MessageHoverMeta({ at, copyText, className }: { at: number; copyText?: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    if (!copyText) return;
    try {
      await navigator.clipboard.writeText(copyText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch { /* clipboard unavailable */ }
  };
  return (
    <span
      data-testid="message-hover-meta"
      className={cn(
        'flex items-center gap-1 text-2xs tabular-nums text-muted-foreground opacity-0 transition-opacity group-hover/msg:opacity-100 group-focus-within/msg:opacity-100',
        className,
      )}
    >
      <time dateTime={new Date(at).toISOString()} title={fullTimestamp(at)}>{formatClockTime(at)}</time>
      {copyText?.trim() && (
        <button
          type="button"
          onClick={() => void copy()}
          title="复制"
          aria-label="复制消息"
          className="inline-flex size-5 cursor-pointer items-center justify-center rounded-sm hover:bg-accent hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
        >
          {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
        </button>
      )}
    </span>
  );
}
