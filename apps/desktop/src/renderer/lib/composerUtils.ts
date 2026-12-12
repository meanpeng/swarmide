import type { ComposerRoute, DraftMention, MentionCandidate, SeatId } from '@swarmide/shared';

export interface SerializedDraft {
  text: string;
  mentions: DraftMention[];
}
export interface TipTapNodeLike {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  content?: TipTapNodeLike[];
}

export function extractDraftFromDoc(doc: TipTapNodeLike): SerializedDraft {
  let text = '';
  const mentions: DraftMention[] = [];
  (doc.content ?? []).forEach((block, blockIdx) => {
    if (blockIdx > 0) text += '\n';
    for (const node of block.content ?? []) {
      if (node.type === 'text' && typeof node.text === 'string') text += node.text;
      else if (node.type === 'hardBreak') text += '\n';
      else if (node.type === 'mention' && node.attrs) {
        const seatId = String(node.attrs.id ?? '') as SeatId;
        const handle = String(node.attrs.label ?? '');
        const start = text.length;
        text += `@${handle}`;
        if (seatId && handle) mentions.push({ seatId, handle, start, end: text.length });
      }
    }
  });
  return { text, mentions };
}

export function computeLocalRoute(text: string, mentions: DraftMention[], focusSeatId: SeatId | null): ComposerRoute {
  if (!mentions.length) return focusSeatId ? { mode: 'focus', seatId: focusSeatId } : { mode: 'lead', mentions: [] };
  if (mentions.length === 1 && !text.slice(0, mentions[0]!.start).trim()) return { mode: 'direct', seatId: mentions[0]!.seatId };
  return { mode: 'lead', mentions: [...new Set(mentions.map((m) => m.seatId))] };
}

export function describeRoute(
  route: ComposerRoute | null,
  seatHandleLookup: (seatId: SeatId) => string | null,
): {
  kind: 'direct' | 'lead_orchestrate' | 'lead_default' | 'focus' | 'invalid';
  label: string;
  targetHandle?: string;
  mentionCount?: number;
} {
  if (!route) return { kind: 'invalid', label: '包含失效 @ 成员，无法发送' };
  if (route.mode === 'direct' || route.mode === 'focus') {
    const handle = seatHandleLookup(route.seatId) ?? route.seatId;
    return { kind: route.mode, label: `${route.mode === 'direct' ? '直达' : '聚焦直达'} → @${handle}`, targetHandle: handle };
  }
  return route.mentions.length > 0
    ? { kind: 'lead_orchestrate', label: `主控编排（涉及 ${route.mentions.length} 个已雇佣成员）`, mentionCount: route.mentions.length }
    : { kind: 'lead_default', label: '发给主控' };
}

export function filterMentionCandidates(candidates: MentionCandidate[], query: string): MentionCandidate[] {
  const q = query.trim().toLowerCase();
  if (!q) return candidates;
  return candidates.filter(
    (c) => c.handle.toLowerCase().includes(q) || c.modelId.toLowerCase().includes(q) || c.backend.toLowerCase().includes(q),
  );
}

function matchCharTrigger(text: string, re: RegExp, ch: string): { idx: number; query: string } | null {
  const m = re.exec(text);
  const idx = m ? text.lastIndexOf(ch) : -1;
  return idx >= 0 ? { idx, query: m![1] ?? '' } : null;
}

export function matchMentionTrigger(textBeforeCaret: string): { atIndex: number; query: string } | null {
  const r = matchCharTrigger(textBeforeCaret, /(?:^|[^A-Za-z0-9._%+-])@([^\s@\uFFFC]*)$/, '@');
  return r ? { atIndex: r.idx, query: r.query } : null;
}

export function matchFileTrigger(textBeforeCaret: string): { hashIndex: number; query: string } | null {
  const r = matchCharTrigger(textBeforeCaret, /(?:^|\s)#([^\s#\uFFFC]*)$/, '#');
  return r ? { hashIndex: r.idx, query: r.query } : null;
}

export function matchSlashTrigger(fullTextBeforeCaret: string): { slashIndex: number; query: string } | null {
  const m = /^\/([^\s/\uFFFC]*)$/.exec(fullTextBeforeCaret);
  return m ? { slashIndex: 0, query: m[1] ?? '' } : null;
}
