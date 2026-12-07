import { useCallback, useEffect, useRef, useState } from 'react';
import type { MentionRejection } from '@swarmide/shared';

const MENTION_REJECTION_LABEL: Record<string, string> = { dismissed: '已解雇', not_in_task: '非本任务成员', not_active: '尚未激活' };
export const formatMentionRejections = (list: readonly MentionRejection[]): string =>
  list.map((r) => `@${r.handle}（${MENTION_REJECTION_LABEL[r.reason] ?? '未知成员'}）`).join('、');

/** Kernel optimistic-concurrency rejection (`KernelError('conflict')`): the caller should refresh and re-confirm. */
export const isRpcConflict = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'conflict';

export const errorMessage = (err: unknown, fallback = ''): string =>
  (err instanceof Error ? err.message : String(err ?? '')) || fallback;

export const truncateText = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max)}…` : text;

export const isMacPlatform = (): boolean =>
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

export function useIntervalNow(active: boolean, ms = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(id);
  }, [active, ms]);
  return now;
}

export function useMountedRef() {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  return mounted;
}

export function useCopyFeedback(resetMs = 1500, { optimistic = false } = {}): [boolean, (text: string) => void] {
  const [copied, setCopied] = useState(false);
  const copy = useCallback((text: string) => {
    const trigger = () => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), resetMs);
    };
    try {
      const write = navigator.clipboard?.writeText;
      if (typeof write !== 'function') {
        if (optimistic) trigger();
        return;
      }
      const res = write.call(navigator.clipboard, text);
      if (optimistic) {
        if (res && typeof res.catch === 'function') void res.catch(() => {});
        trigger();
      } else if (res && typeof res.then === 'function') {
        void res.then(trigger, () => {});
      } else {
        trigger();
      }
    } catch { /* clipboard unavailable */ }
  }, [resetMs, optimistic]);
  return [copied, copy];
}
